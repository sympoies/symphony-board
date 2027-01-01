// Headless render smoke for the UI. The unit tests cover the pure model, and
// `vite build` covers the type/bundle layer — but neither RENDERS the React
// tree, so a render-only crash (e.g. a reserved `ref` prop) slips through. This
// script actually renders the built app in headless Chrome against the bundled
// sample contract and asserts the board, graph, activity feed, and settings page
// draw with ZERO console errors / uncaught exceptions.
//
// Self-contained: it serves dist/ from an in-process HTTP server and drives
// Chrome over the DevTools Protocol using Node's built-in WebSocket/fetch — no
// extra dependencies. Chrome binary: $CHROME_BIN, else a platform default.
//
//   pnpm --filter @symphony-board/ui run build && pnpm --filter @symphony-board/ui run smoke

import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, normalize } from "node:path";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir, platform } from "node:os";
// Source of truth for the seed/buffer sizes, so the assertions below track the
// constants (a retune updates here, not a frozen literal that could rot).
import { LIVE_SEED_LIMIT, LIVE_EVENT_BUFFER_LIMIT } from "../src/live-config.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..", "..", "..");
const DIST = join(__dirname, "..", process.env.SYMPHONY_BOARD_SMOKE_DIST || "dist");
const STANDALONE_SEED_CONFIG = join(ROOT, "config", "standalone-default-sources.json");
const STANDALONE_SMOKE = process.env.SYMPHONY_BOARD_SMOKE_STANDALONE === "1";
const FIRST_PAINT_SCRIPT_MARKER = "Apply the persisted color mode BEFORE first paint";

function firstPaintScriptFromHtml(html) {
  const markerIndex = html.indexOf(FIRST_PAINT_SCRIPT_MARKER);
  if (markerIndex < 0) return null;
  const openTagStart = html.lastIndexOf("<script", markerIndex);
  if (openTagStart < 0) return null;
  const openTagEnd = html.indexOf(">", openTagStart);
  if (openTagEnd < 0 || openTagEnd > markerIndex) return null;
  const closeTagStart = html.indexOf("</script>", markerIndex);
  if (closeTagStart < 0) return null;
  return html.slice(openTagEnd + 1, closeTagStart);
}

// Durations, not ports. envPort caps at 65535, so reusing it here would reject
// any run budget above about a minute with an "invalid port" error.
function envMs(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`invalid ${name}: ${raw}`);
  return n;
}
function envPort(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`invalid ${name}: ${raw}`);
  return n;
}
const HTTP_PORT = envPort("SYMPHONY_BOARD_SMOKE_HTTP_PORT", 4399);
const SMOKE_AUTHOR_AVATAR = `http://127.0.0.1:${HTTP_PORT}/__smoke/author-avatar.svg`;
const STANDALONE_API_PORT = envPort("SYMPHONY_BOARD_SMOKE_STANDALONE_API_PORT", 8787);
const CDP_PORT = envPort("SYMPHONY_BOARD_SMOKE_CDP_PORT", 9333);
import { DEFAULT_RUN_MS, DEFAULT_WAIT_MS, waitDeadline } from "./smoke-wait.mjs";

// Budget for ONE wait, and the backstop for the whole run. These used to be a
// single 60s value that every wait shared, which meant the later half of the
// suite stopped waiting at all -- see smoke-wait.mjs for why that is silent.
const WAIT_MS = envMs("SYMPHONY_BOARD_SMOKE_WAIT_MS", DEFAULT_WAIT_MS);
const RUN_MS = envMs("SYMPHONY_BOARD_SMOKE_RUN_MS", DEFAULT_RUN_MS);
// Startup only: how long to wait for Chrome's first page target to appear.
const DEADLINE_MS = 60000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png" };
const ACTIVITY_SMOKE_ROWS = 1200;
// The sample's comment rows (contract 4.9.1 names their target) are carried
// through once, at the head of the feed, rather than cycled into the 1,200: the
// synthetic rows are a function of `i % rows`, so a sample row more or less
// would reshuffle every commit fixture the Commits assertions count.
const ACTIVITY_SMOKE_COMMENT_ROWS = 2;
let rangeResponseDelayMs = 500;
let contractResponseDelayMs = 0;

// A minimal in-process mock of the board daemon's sync control surface, so the
// headless render exercises the writer-owned manual-sync affordance (the static
// dist has no daemon). A POST starts a "running" run that completes shortly after
// (current -> last), so the UI shows running, then reloaded.
const CORS_HEADERS = STANDALONE_SMOKE
  ? {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Symphony-Sync-Control, x-symphony-sync-control",
      "Access-Control-Max-Age": "600",
    }
  : {};
const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS_HEADERS };
const syncMock = { current: null, last: null, seq: 0 };
// The hidden #/debug fill-height tabs read these two writer-daemon surfaces:
// GET /api/stats feeds the Sync runs table (stats.sync_runs) and GET /api/logs
// feeds the Daemon log tail. Enough rows/lines to overflow any viewport so the
// fill panels actually scroll internally (the fill-height assertions below
// depend on the content exceeding the viewport-capped panel height).
const STORE_STATS_MOCK = (() => {
  const sources = ["github", "gitlab:gitlab.com", "gitlab:gitlab.gamania.com"];
  const sync_runs = Array.from({ length: 40 }, (_, i) => ({
    run_id: 40 - i,
    source_id: sources[i % sources.length],
    mode: i % 4 === 0 ? "full" : "incremental",
    status: i % 7 === 0 ? "error" : "ok",
    started_at: `2026-06-23T05:${String(59 - (i % 60)).padStart(2, "0")}:00Z`,
    finished_at: `2026-06-23T05:${String(59 - (i % 60)).padStart(2, "0")}:04Z`,
    items_seen: 1800 + i,
    edges_seen: 2300 + i,
    activities_seen: 11000 + i * 3,
    graphql_requests: i % 5 === 0 ? null : 40 + i,
    graphql_cost: i % 5 === 0 ? null : 90 + i,
    graphql_cost_unknown: i % 6 === 0 ? 1 : 0,
    error: i % 7 === 0 ? "rate limited: secondary limit hit, backing off" : null,
  }));
  return {
    generated_at: "2026-06-23T05:02:00Z",
    db: { driver: "postgres", schema_version: 12 },
    tables: {},
    items: { live: 1836, tombstoned: 0, by_kind: {}, by_state: {}, by_source: {} },
    edges: { live: 2368, tombstoned: 0, by_type: {}, by_lifecycle: {} },
    activities: { total: 11670, by_kind: {}, earliest: null, latest: null },
    sync_runs,
  };
})();
const DAEMON_LOG_MOCK = Array.from({ length: 200 }, (_, i) => ({
  seq: i + 1,
  ts: `2026-06-22T21:32:${String(i % 60).padStart(2, "0")}.000Z`,
  level: i % 41 === 0 ? "error" : i % 23 === 0 ? "warn" : "info",
  message: `[gitlab:gitlab.gamania.com] project terrylin/repo-${i % 9}: activity fetched ${i % 5} records`,
}));
let cachedSyncSources = null;
let contractRequestCount = 0;
// #488: under the range-as-download model the primary load is /api/range (the
// static ./contract.json is only the default-90d / static-deploy fast-path), so
// the refresh assertion below counts range requests, not contract.json hits.
let rangeRequestCount = 0;
// Every /api/range URL, in order, so a check can see which projection a page asked for.
const rangeRequestLog = [];
// The Commits rail per-file breakdown (see the /api/commit-files stub below).
let commitFilesRequestCount = 0;
let commitFilesLastRequestedSha = "";
// Deep and wide on purpose: eleven files across nested directories make a tree
// tall enough that a fixed-height window on it would clip visibly.
const SMOKE_COMMIT_FILE_PATHS = [
  "README.md",
  "docs/DESIGN.md",
  "docs/devlog/2026-09.md",
  "packages/ui/src/components/CommitDetail.tsx",
  "packages/ui/src/components/CommitFileList.tsx",
  "packages/ui/src/components/CommitsRail.tsx",
  "packages/ui/src/commit-file-tree.ts",
  "packages/ui/src/styles.css",
  "packages/ui/test/commit-file-tree.test.ts",
  "src/server/commit-files.ts",
  "test/commit-files.test.ts",
];
// The ones whose client ended the request before the answer.
const rangeStoppedLog = [];
let rangeFails = false;
let graphNeighborhoodRequestCount = 0;
const graphNeighborhoodRequestUrls = [];
let graphNeighborhoodFailOnce = false;
let graphNeighborhoodDelayDepth = null;
let graphNeighborhoodDelayMs = 0;
let graphNeighborhoodForcedLimitReason = null;
// A server that predates `scope=program`: it ignores the parameter and answers
// the ordinary neighbourhood.
let graphNeighborhoodIgnoreScope = false;
// Answer from tracked items only: the sample tracker then has no untracked
// child, which no visibility choice could hide.
let graphNeighborhoodTrackedOnly = false;
const MENTION_ONLY_FOCUS_REF = "github:github.com|ISSUE_e";
const PROGRAM_TRACKER_REF = "github:github.com|ISSUE_c";
let activityDailyRequestCount = 0;
let liveSnapshotRequestCount = 0;
const liveSnapshotRequestUrls = [];
let capabilitiesRequestCount = 0;
let liveSnapshotLarge = false;
let liveSnapshotRankFit = false;
let secretValidationRequestCount = 0;
const secretRequestLog = [];
const CAPABILITIES_MOCK = {
  schema: "symphony-board-capabilities/1",
  generated_at: "2026-07-02T12:00:00.000Z",
  server: {
    mode: "smoke",
    contract: true,
    range: true,
    graph_neighborhood: true,
    stats: true,
    activity_daily: true,
    review_candidates: true,
  },
  live: {
    reads: true,
    snapshot: true,
    stream: true,
    transport: ["sse"],
    provider_webhooks: ["github"],
    status: "ready",
    latest_seq: 3,
    latest_event_at: "2026-07-02T11:59:00.000Z",
    snapshot_generated_at: "2026-07-02T12:00:00.000Z",
    allowlist: { enabled: true, count: 2 },
    webhook_setup: {
      provider: "github",
      public_url: "https://deploy.example/webhooks/github",
      events: ["issues", "pull_request"],
    },
  },
};
async function syncSources() {
  if (cachedSyncSources) return cachedSyncSources;
  try {
    const env = JSON.parse((await readFile(join(DIST, "contract.json"))).toString("utf8"));
    cachedSyncSources = (env.sources || []).map((s) => ({ source_id: s.source_id, display_name: s.display_name ?? null, kind: s.kind }));
  } catch {
    cachedSyncSources = [];
  }
  return cachedSyncSources;
}
function startSyncMock(req = {}) {
  const run = {
    run_id: `smoke-${++syncMock.seq}`,
    trigger: "manual",
    mode: req.mode === "full" ? "full" : "incremental",
    dry_run: !!req.dry_run,
    source_scope: req.source_id ?? null,
    status: "running",
    started_at: new Date().toISOString(),
    finished_at: null,
    emitted: false,
    totals: null,
    sources: [],
    error: null,
  };
  syncMock.current = run;
  setTimeout(() => {
    syncMock.current = null;
    if (run.mode === "full") {
      syncMock.pause = { run_id: "sweep", source_scope: null, status: "paused", resume_at: "2030-01-02T03:04:05.000Z" };
      return;
    }
    syncMock.last = {
      ...run,
      status: "ok",
      finished_at: new Date().toISOString(),
      emitted: !run.dry_run,
      totals: { items: 5, edges: 1, activities: 2, soft_deleted: 0, soft_deleted_edges: 0 },
    };
  }, 600);
}
function readBody(req) {
  return new Promise((resolve) => {
    let d = "";
    req.on("data", (c) => (d += c));
    req.on("end", () => resolve(d));
    req.on("error", () => resolve(""));
  });
}

function withSmokeHeaderSources(env) {
  const sources = Array.isArray(env.sources) ? env.sources : [];
  if (sources.length >= 3 || sources.some((s) => s?.source_id === "gitlab:gitlab.gamania.com")) return env;
  const gitlab = sources.find((s) => s?.kind === "gitlab") ?? sources[0] ?? {};
  return {
    ...env,
    sources: [
      ...sources,
      {
        ...gitlab,
        source_id: "gitlab:gitlab.gamania.com",
        kind: "gitlab",
        host: "gitlab.gamania.com",
        display_name: "GitLab (Gamania)",
        last_status: "ok",
        last_success_at: env.generated_at ?? gitlab.last_success_at ?? null,
        color: null,
      },
    ],
  };
}

// A minimal mock of the writer-owned config control plane, so the headless
// render exercises the Settings -> Sources editor (capability present, one
// credential set and one missing). PUTs adopt the submitted document like the real
// daemon (validation is not mocked — the editor only sees success here).
const configMock = { doc: null, secrets: {} };
async function standaloneSeedConfig() {
  return JSON.parse(await readFile(STANDALONE_SEED_CONFIG, "utf8"));
}
async function configMockDoc() {
  if (configMock.doc) return configMock.doc;
  if (STANDALONE_SMOKE) {
    configMock.doc = await standaloneSeedConfig();
    return configMock.doc;
  }
  const sources = (await syncSources()).map((s) => ({
    source_id: s.source_id,
    kind: s.kind,
    host: `${s.kind}.example.com`,
    display_name: s.display_name ?? undefined,
    token_env: `${s.kind.toUpperCase()}_TOKEN`,
    graphql_url: `https://${s.kind}.example.com/api/graphql`,
    projects: ["example/repo"],
  }));
  configMock.doc = { db_path: "data/board.db", sources };
  return configMock.doc;
}

function configCredentialEnvs(source) {
  const out = [];
  const push = (env) => {
    if (typeof env !== "string") return;
    const trimmed = env.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  for (const env of [source.token_env, ...(source.fallback_token_envs || [])]) push(env);
  return out;
}

// A small, valid `live-snapshot/1` payload for the #/live seed. Three events
// with distinct seqs (newest-first) cover the feed rows; one carries an
// event-level `url` permalink (a comment), one only a target url, and one is
// outside the 5h pulse window so Activity proves the rolling-window count while
// Buffer proves every retained memory-cap row remains counted.
function liveSnapshotMock() {
  const now = Date.now();
  const newest = new Date(now - 5_000).toISOString();
  const outsideTrailingHour = new Date(now - 70 * 60_000).toISOString();
  const outsidePulseWindow = new Date(now - 6 * 60 * 60_000).toISOString();
  const generated_at = new Date(now).toISOString();
  const baseEvents = [
      {
        seq: 3,
        event_id: "smoke-live-2",
        source_id: "github:github.com",
        provider: "github",
        received_at: newest,
        occurred_at: newest,
        event_type: "issue_comment",
        action: "created",
        category: "comment",
        actor: {
          login: "octocat",
          display_name: "The Octocat",
          avatar_url: "https://avatars.githubusercontent.com/u/583231?v=4",
          profile_url: "https://github.com/octocat",
        },
        target: { kind: "issue", source_id: "github:github.com", project_path: "acme/widgets", number: 42, title: "Widget overflow", url: "https://github.com/acme/widgets/issues/42" },
        title: "octocat commented on Widget overflow",
        body: "Looks good, shipping.",
        url: "https://github.com/acme/widgets/issues/42#issuecomment-99",
      },
      {
        seq: 2,
        event_id: "smoke-live-1",
        source_id: "github:github.com",
        provider: "github",
        received_at: outsideTrailingHour,
        occurred_at: outsideTrailingHour,
        event_type: "pull_request",
        action: "opened",
        category: "change_request",
        actor: { login: "hubot" },
        target: { kind: "change_request", source_id: "github:github.com", project_path: "acme/widgets", number: 7, title: "Add live feed", url: "https://github.com/acme/widgets/pull/7" },
        title: "hubot opened Add live feed",
      },
      {
        seq: 1,
        event_id: "smoke-live-0",
        source_id: "github:github.com",
        provider: "github",
        received_at: outsidePulseWindow,
        occurred_at: outsidePulseWindow,
        event_type: "issue_comment",
        action: "created",
        category: "comment",
        actor: { login: "octocat" },
        target: { kind: "issue", source_id: "github:github.com", project_path: "acme/widgets", number: 41, title: "Old widget note", url: "https://github.com/acme/widgets/issues/41" },
        title: "octocat commented on Old widget note",
        body: "Older than the Live pulse window.",
        url: "https://github.com/acme/widgets/issues/41#issuecomment-41",
      },
    ];
  if (!liveSnapshotLarge) {
    if (liveSnapshotRankFit) {
      const longRows = Array.from({ length: 14 }, (_, i) =>
        `| Long delivery comment row ${i + 1} | fixed-now | Tables and paragraphs stay inside the card while navigation remains pinned. |`,
      );
      const longBody = [
        "Delivery Review Outcome",
        "",
        "- Reviewable: PR #374",
        "- Decision: proceed-to-merge",
        "- Lenses: testing, maintainability, security, performance, red-team",
        "- Validation: `pnpm --filter @symphony-board/ui run smoke; pnpm run typecheck && pnpm test`",
        "",
        // Keep the midpoint swipe outside the two-pixel edge tolerance
        // even when the browser uses a narrow system font.
        "| Review item | Disposition | Reason for the decision |",
        "| --- | --- | --- |",
        "| Analytics review/thread call-site coverage gap | fixed-now | Render smoke keeps the review drilldown covered. |",
        "| Reviews repo-breakdown click-through coverage gap | fixed-now | The mobile detail card must scroll without moving navigation. |",
        "| Long delivery comment body | regression guard | Tables and paragraphs stay inside the card. |",
        ...longRows,
        "",
        "This trailing paragraph intentionally makes the mobile detail body tall enough to need its own scroll region.",
        "",
        // Untrusted raw HTML in a provider body — exercises the rehype-raw +
        // rehype-sanitize chain (react-markdown 10, liveMarkdownSchema). Safe
        // inline tags must survive; <script>, <img> (dropped from the schema to
        // block tracking pixels), and javascript: URLs must be stripped. If any
        // survived, window.__xss would be set on render.
        "Press <kbd>Ctrl</kbd>+<kbd>K</kbd> to search — H<sub>2</sub>O stays inline.",
        // A surviving safe tag carrying an event-handler attribute: the tag is
        // kept but the onclick must be stripped (attribute-level sanitization).
        'Then <kbd onclick="window.__xss = \'kbd\';">Esc</kbd> keeps no handler.',
        "",
        '<script>window.__xss = "script";</script>',
        "",
        '<img src="x" alt="pixel" onerror="window.__xss = \'img\';">',
        "",
        "A [tracking link](javascript:window.__xss='href') must render with a neutralized href.",
      ].join("\n");
      const rankEvents = Array.from({ length: 6 }, (_, i) => {
        const seq = 20 - i;
        const n = i + 1;
        return {
          seq,
          event_id: `smoke-live-rank-fit-${n}`,
          source_id: "github:github.com",
          provider: "github",
          received_at: newest,
          occurred_at: newest,
          event_type: "push",
          action: "committed",
          category: "commit",
          actor: {
            login: `rank-user-${n}`,
            display_name: `Rank User ${n}`,
            avatar_url: null,
            profile_url: `https://github.com/rank-user-${n}`,
          },
          target: {
            kind: "commit",
            source_id: "github:github.com",
            project_path: `rank-org/rank-repo-${n}`,
            number: seq,
            title: `Rank fit commit ${n}`,
            url: `https://github.com/rank-org/rank-repo-${n}/commit/${seq}`,
          },
          title: `rank-user-${n} committed ${seq}`,
          body: n === 2 ? longBody : undefined,
        };
      });
      return {
        schema: "live-snapshot/1",
        max_seq: 20,
        generated_at,
        events: [...rankEvents, ...baseEvents],
      };
    }
    return {
      schema: "live-snapshot/1",
      max_seq: 3,
      generated_at,
      events: baseEvents,
    };
  }
  const largeEvents = [
    { ...baseEvents[0], seq: 1000, event_id: "smoke-live-large-1000" },
    { ...baseEvents[1], seq: 999, event_id: "smoke-live-large-999" },
    { ...baseEvents[2], seq: 998, event_id: "smoke-live-large-998" },
    ...Array.from({ length: 997 }, (_, i) => {
      const seq = 997 - i;
      return {
        seq,
        event_id: `smoke-live-large-${seq}`,
        source_id: "github:github.com",
        provider: "github",
        received_at: outsidePulseWindow,
        occurred_at: outsidePulseWindow,
        event_type: "push",
        action: "committed",
        category: "commit",
        actor: { login: "hubot" },
        target: { kind: "commit", source_id: "github:github.com", project_path: "acme/widgets", number: seq, title: `Historical commit ${seq}`, url: `https://github.com/acme/widgets/commit/${seq}` },
        title: `hubot committed historical ${seq}`,
      };
    }),
  ];
  return {
    schema: "live-snapshot/1",
    max_seq: 1000,
    generated_at,
    events: largeEvents,
  };
}

function chromeBinary() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  if (platform() === "darwin") return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  for (const c of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) return c; // PATH lookup
  return "google-chrome";
}

function fail(msg) {
  console.error(`render-smoke FAIL: ${msg}`);
  process.exitCode = 1;
}

const SMOKE_COMMIT_TYPES = ["fix", "feat", "docs", "chore", "test", "refactor", "ci"];
const SMOKE_COMMIT_SCOPES = ["ui", "api", "sync", "contract", "db"];

// The tracked sample has no `mentions` edge, and the Graph overview only offers
// a toggle for a relation type that is loaded. One mention between the GitLab
// pair (already joined by `closes`, so no node or component changes) gives the
// mentions toggle and its target sub-filter something to act on.
const SMOKE_MENTION_EDGE = {
  type: "mentions",
  from: "gitlab:gitlab.com|gid://gitlab/MergeRequest/201",
  to: "gitlab:gitlab.com|gid://gitlab/Issue/101",
  from_state: "open",
  to_state: "open",
  lifecycle: null,
};

function inflateActivityContract(body) {
  const env = withSmokeHeaderSources(JSON.parse(body.toString("utf8")));
  if (Array.isArray(env.edges) && !env.edges.some((edge) => edge.type === "mentions")) env.edges = [...env.edges, SMOKE_MENTION_EDGE];
  if (!Array.isArray(env.activities) || env.activities.length === 0) return JSON.stringify(env);

  const baseTime = Date.parse(env.activities[0].occurred_at) || Date.parse(env.generated_at) || Date.now();
  // The sample's change requests, for the commit rows that name one below.
  const changeRequests = (env.items || []).filter((item) => item.kind === "change_request" && item.iid != null);
  const cycled = env.activities.filter((a) => a.kind !== "comment");
  const comments = env.activities
    .filter((a) => a.kind === "comment")
    .map((a, k) => ({ ...a, occurred_at: new Date(baseTime + (k + 1) * 60_000).toISOString() }))
    .reverse();
  const generated = Array.from({ length: ACTIVITY_SMOKE_ROWS }, (_, i) => {
    const a = cycled[i % cycled.length];
    // 4.0.0 dropped activity `id`/`summary`; rows are keyed on source_id|external_id
    // (external_id made unique per synthetic row) and titled from the structured fields.
    return {
      ...a,
      external_id: `${a.external_id}:smoke:${i}`,
      // Three commit rows in four carry a conventional-commit prefix, so the
      // type and scope panes have a vocabulary to chart; the fourth keeps the
      // bare subject, which is the honest "other" every real repository has.
      title:
        a.kind === "commit" && i % 4 !== 0
          ? `${SMOKE_COMMIT_TYPES[i % SMOKE_COMMIT_TYPES.length]}(${SMOKE_COMMIT_SCOPES[i % SMOKE_COMMIT_SCOPES.length]}): ${a.title || "commit"} smoke ${i}`
          : `${a.title || `${a.action} ${a.kind}`} smoke ${i}`,
      occurred_at: new Date(baseTime - i * 60_000).toISOString(),
      details: {
        ...(a.details && typeof a.details === "object" && !Array.isArray(a.details) ? a.details : {}),
        ...(a.actor === "maintainer" ? { actor_avatar_url: SMOKE_AUTHOR_AVATAR } : {}),
        ...(a.kind === "commit"
          ? {
              // Every third commit carries a long branch name so the Commits page
              // exercises a wide `commit-ref-chip` (regression guard for the chip
              // wrapping past the fixed virtualized row height in portrait).
              // ...and every fifth carries NONE, so the fixture contains the
              // short card too. A uniform fixture cannot see a card that is
              // floored taller than its own content: every row measured the
              // same, so one sample looked right while the shape that had
              // fewer facts kept its blank space.
              ...(i % 5 === 0
                ? {}
                : {
                    refs: [
                      i % 3 === 0
                        ? "refs/heads/feat/android-thin-client-shell-portrait-overflow-guard"
                        : i % 2 === 0
                          ? "refs/heads/main"
                          : "refs/heads/release",
                    ],
                  }),
              ...(i % 3 === 0 ? { body: `Smoke body ${i}\n\nRendered commit body details.` } : {}),
              // Line counts on most rows, none on every fourth: absent is the
              // real shape for a merge commit and for anything the producer
              // could not read, so the fixture has to contain a row that shows
              // no diffstat beside rows that do.
              // (Every sixteenth row keeps its counts AND is a merge, below: the
              // shape a producer that predates the merge rule would emit.)
              ...(i % 4 === 0 && i % 16 !== 0 ? {} : { additions: (i * 7) % 250, deletions: (i * 3) % 90 }),
              // Half of the rows without counts say why: they are merges. The
              // other half stay the "could not be read" shape, so the fixture
              // holds both and the page has to tell them apart. A merge that
              // does carry counts still shows the tag, never both.
              ...(i % 8 === 0 ? { merge: true } : {}),
              // Every commit names the repository's default branch except every
              // seventh, which is the row an older producer would have written.
              ...(i % 7 === 0 ? {} : { default_branch: "main" }),
              // The three answers a commit can carry about its change request
              // (4.8.2): a link to one of the sample's items, an explicit
              // "none", and no answer at all.
              ...(i % 3 === 0 && changeRequests.length > 0
                ? { change_request: { ref: changeRequests[i % changeRequests.length].id, iid: changeRequests[i % changeRequests.length].iid } }
                : i % 3 === 1
                  ? { change_request: null }
                  : {}),
            }
          : {}),
        smoke_index: i,
      },
    };
  });
  const activities = [...comments, ...generated];
  return JSON.stringify({ ...env, activities, commit_file_stats: smokeCommitFileStats(activities) });
}

// The producer's per-repository file aggregate (contract 4.9.0), built over the
// fixture's own commit rows so its `shas` match commits that are on screen:
// five files and two directories per repository, each naming every fifth
// commit, with three commits per repository left unscanned.
function smokeCommitFileStats(activities) {
  const repos = new Map();
  activities.forEach((a, i) => {
    if (a.kind !== "commit" || !a.project_path || a.details?.merge === true) return;
    const key = `${a.source_id}|${a.project_path}`;
    const repo = repos.get(key) ?? { source_id: a.source_id, project_path: a.project_path, rows: [] };
    repo.rows.push({ sha: String(a.details?.sha ?? ""), slot: i % 5 });
    repos.set(key, repo);
  });
  const entry = (path, rows, scale) => ({
    path,
    commits: rows.length,
    additions: rows.length * scale,
    deletions: rows.length,
    authors: 1 + (rows.length % 3),
    shas: [...new Set(rows.map((row) => row.sha.slice(0, 12)).filter(Boolean))].slice(0, 100),
  });
  return {
    repos: [...repos.values()].map((repo) => ({
      source_id: repo.source_id,
      project_path: repo.project_path,
      commits: repo.rows.length,
      scanned: Math.max(0, repo.rows.length - 3),
      truncated: 0,
      files: 40,
      top_files: [0, 1, 2, 3, 4]
        .map((slot) => entry(`packages/ui/src/components/SmokeFile${slot}.tsx`, repo.rows.filter((row) => row.slot === slot), 7 + slot))
        .filter((file) => file.commits > 0)
        .sort((a, b) => b.commits - a.commits || a.path.localeCompare(b.path)),
      top_dirs: [entry("packages/ui/", repo.rows.filter((row) => row.slot < 3), 9), entry("./", repo.rows.filter((row) => row.slot >= 3), 2)].filter((dir) => dir.commits > 0),
    })),
  };
}

function parseInflatedContract(rawBody) {
  const body = inflateActivityContract(rawBody);
  return JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : body);
}

function timestampMs(value) {
  const ms = Date.parse(value || "");
  return Number.isFinite(ms) ? ms : null;
}

function inRange(value, fromMs, toMs) {
  const ms = timestampMs(value);
  return ms !== null && ms >= fromMs && ms <= toMs;
}

function rangeProjection(rawBody, reqUrl) {
  const url = new URL(reqUrl, `http://127.0.0.1:${HTTP_PORT}`);
  const fromDate = url.searchParams.get("from") || "";
  const toDate = url.searchParams.get("to") || "";
  const fromIso = `${fromDate}T00:00:00.000Z`;
  const toIso = `${toDate}T23:59:59.999Z`;
  const fromMs = timestampMs(fromIso);
  const toMs = timestampMs(toIso);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate) || fromMs === null || toMs === null || fromMs > toMs) {
    return { status: 400, body: JSON.stringify({ error: "bad range" }) };
  }

  const env = parseInflatedContract(rawBody);
  const byId = new Map(env.items.map((item) => [item.id, item]));
  const primaryIds = new Set(env.items.filter((item) => inRange(item.updated_at, fromMs, toMs)).map((item) => item.id));
  const selectedEdges = new Map();
  const addEdge = (edge) => selectedEdges.set(`${edge.type}\u0000${edge.from}\u0000${edge.to}`, edge);
  for (const edge of env.edges) {
    if (primaryIds.has(edge.from) || primaryIds.has(edge.to)) addEdge(edge);
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (inRange(from?.updated_at, fromMs, toMs) || inRange(to?.updated_at, fromMs, toMs)) addEdge(edge);
  }
  // The producer's program tracker pin (contract 4.8.0): an open item labeled
  // `workflow::tracking` with outgoing `parent` edges is emitted whatever the
  // range, with those edges and the `blocks` edges whose two endpoints are both
  // children of pinned trackers. (The producer's cap is not mirrored here.)
  const trackerIds = new Set();
  const trackerChildIds = new Set();
  for (const edge of env.edges) {
    const tracker = byId.get(edge.from);
    if (edge.type !== "parent" || tracker?.state !== "open" || !tracker.labels.some((label) => label.name === "workflow::tracking")) continue;
    trackerIds.add(edge.from);
    trackerChildIds.add(edge.to);
  }
  for (const edge of env.edges) {
    if (edge.type === "parent" ? trackerIds.has(edge.from) : edge.type === "blocks" && trackerChildIds.has(edge.from) && trackerChildIds.has(edge.to)) addEdge(edge);
  }

  const endpointIds = new Set();
  for (const edge of selectedEdges.values()) {
    endpointIds.add(edge.from);
    endpointIds.add(edge.to);
  }
  const rangedActivities = (env.activities || []).filter((activity) => inRange(activity.occurred_at, fromMs, toMs));
  const activityTargetIds = new Set();
  for (const activity of rangedActivities) {
    if (activity.kind === "review" && activity.target_ref && byId.has(activity.target_ref)) activityTargetIds.add(activity.target_ref);
  }
  const emittedIds = new Set([...primaryIds, ...endpointIds, ...activityTargetIds]);
  const items = env.items
    .filter((item) => emittedIds.has(item.id))
    .map((item) => {
      const window_reasons = [];
      if (primaryIds.has(item.id)) window_reasons.push("primary");
      if (endpointIds.has(item.id)) window_reasons.push("edge_endpoint");
      if (activityTargetIds.has(item.id)) window_reasons.push("activity_target");
      if (trackerIds.has(item.id)) window_reasons.push("program_tracker");
      return { ...item, window_reasons };
    });
  const edgeEndpointItems = items.filter((item) => item.window_reasons.includes("edge_endpoint") && !item.window_reasons.includes("primary")).length;
  const activityTargetItems = items.filter((item) => item.window_reasons.includes("activity_target") && !item.window_reasons.includes("primary")).length;
  // The producer's opt-in `view=commits` projection (contract 4.11.0): commit
  // rows and the change requests they name, no other kinds, edges, or threads.
  const commitsView = url.searchParams.get("view") === "commits";
  const commitRows = rangedActivities.filter((activity) => activity.kind === "commit");
  const commitChangeRequestRefs = new Set(commitRows.map((activity) => activity.details?.change_request?.ref).filter(Boolean));
  return {
    status: 200,
    body: JSON.stringify({
      ...env,
      items: commitsView ? items.filter((item) => commitChangeRequestRefs.has(item.id)) : items,
      edges: commitsView ? [] : [...selectedEdges.values()],
      activities: commitsView ? commitRows : rangedActivities,
      ...(commitsView ? { review_threads: [] } : {}),
      aggregates: [],
      repo_metrics: (env.repo_metrics || []).map((metric) => ({
        ...metric,
        window: { ...metric.window, kind: "time_range", from: fromIso, to: toIso },
      })),
      item_window: {
        scope: "boardWindow",
        window: { kind: "active_since", basis: "item_updated_at", since: fromIso, days: null, edge_filter: null },
        primary_items: primaryIds.size,
        edge_endpoint_items: edgeEndpointItems,
        activity_target_items: activityTargetItems,
        total_items: env.items.length,
        truncated: true,
      },
      range_query: { kind: "time_range", timezone: "UTC", from: fromIso, to: toIso, ...(commitsView ? { view: "commits" } : {}) },
    }),
  };
}

function graphNeighborhoodProjection(rawBody, reqUrl) {
  const env = parseInflatedContract(rawBody);
  const url = new URL(reqUrl, `http://127.0.0.1:${HTTP_PORT}`);
  const focusRef = url.searchParams.get("ref") || "";
  const requestedDepth = Number(url.searchParams.get("depth") || 1);
  const byId = new Map(env.items.map((item) => [item.id, item]));
  const focus = byId.get(focusRef);
  if (!focus) return { status: 404, body: JSON.stringify({ error: "focus ref not found" }) };

  // A tracker's program scope, as the server builds it: its children, every
  // `blocks` edge into a child, and every `closes` edge into a child. Its
  // ordinary scope returns every direct edge, which is what tells the UI that
  // the focus is a tracker at all.
  const envEdges = graphNeighborhoodTrackedOnly ? env.edges.filter((edge) => byId.has(edge.from) && byId.has(edge.to)) : env.edges;
  const parentEdges = envEdges.filter((edge) => edge.type === "parent" && edge.from === focusRef && edge.to !== focusRef);
  const programScope = !graphNeighborhoodIgnoreScope && url.searchParams.get("scope") === "program";
  if (programScope || parentEdges.length > 0) {
    const program = programScope;
    const children = new Set(parentEdges.map((edge) => edge.to));
    const edges = program
      ? [...parentEdges, ...envEdges.filter((edge) => (edge.type === "blocks" || edge.type === "closes") && children.has(edge.to))]
      : envEdges.filter((edge) => edge.from === focusRef || edge.to === focusRef);
    const hopOf = (ref) => (ref === focusRef ? 0 : !program || children.has(ref) ? 1 : 2);
    const nodes = [...new Set([focusRef, ...edges.flatMap((edge) => [edge.from, edge.to])])]
      .map((ref) => ({ ref, hop: hopOf(ref), item: byId.get(ref) ?? null }))
      .sort((a, b) => a.hop - b.hop || a.ref.localeCompare(b.ref));
    return {
      status: 200,
      body: JSON.stringify({
        schema: "symphony-board-graph-neighborhood/1",
        generated_at: "2026-07-02T12:00:00.000Z",
        focus_ref: focusRef,
        requested_depth: program ? 2 : requestedDepth,
        reached_depth: Math.max(...nodes.map((node) => node.hop)),
        complete: true,
        limit_reasons: [],
        limits: { max_depth: 5, max_nodes: 200, max_edges: 500 },
        counts: { nodes: nodes.length, edges: edges.length },
        nodes,
        edges,
      }),
    };
  }

  const incidentEdge = (edge) =>
    (edge.from === focusRef && byId.has(edge.to)) || (edge.to === focusRef && byId.has(edge.from));
  const directEdge = env.edges.find((edge) => edge.type !== "mentions" && incidentEdge(edge))
    ?? env.edges.find(incidentEdge);
  const direct = directEdge
    ? byId.get(directEdge.from === focusRef ? directEdge.to : directEdge.from)
    : env.items.find((item) => item.id !== focusRef);
  if (!direct) return { status: 404, body: JSON.stringify({ error: "smoke neighbour not found" }) };

  // Recast this one focus response as mention-only to exercise the focused
  // relation view while the overview mention preference remains off.
  const firstEdge = focusRef === MENTION_ONLY_FOCUS_REF && directEdge
    ? { ...directEdge, type: "mentions", lifecycle: null }
    : directEdge ?? {
        type: "closes",
        from: focusRef,
        to: direct.id,
        from_state: focus.state,
        to_state: direct.state,
        lifecycle: null,
      };
  const secondHopId = `${focus.source_id}|SMOKE_SECOND_HOP_${requestedDepth}`;
  const secondHop = {
    ...focus,
    id: secondHopId,
    external_id: `SMOKE_SECOND_HOP_${requestedDepth}`,
    iid: 99999,
    url: `${focus.url}#second-hop-smoke`,
    title: `Second-hop smoke relation depth ${requestedDepth}`,
    state: "closed",
    state_raw: "CLOSED",
    state_reason: "completed",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    closed_at: "2026-01-02T00:00:00Z",
    merged_at: null,
    window_reasons: ["edge_endpoint"],
  };
  const secondEdge = {
    type: "mentions",
    from: direct.id,
    to: secondHopId,
    from_state: direct.state,
    to_state: secondHop.state,
    lifecycle: null,
  };
  const includeSecondHop = requestedDepth >= 2 && url.searchParams.get("mentions") === "all";
  const nodes = [
    { ref: focus.id, hop: 0, item: focus },
    { ref: direct.id, hop: 1, item: direct },
    ...(includeSecondHop ? [{ ref: secondHop.id, hop: 2, item: secondHop }] : []),
  ];
  const edges = [firstEdge, ...(includeSecondHop ? [secondEdge] : [])];
  return {
    status: 200,
    body: JSON.stringify({
      schema: "symphony-board-graph-neighborhood/1",
      generated_at: "2026-07-02T12:00:00.000Z",
      focus_ref: focusRef,
      requested_depth: requestedDepth,
      reached_depth: includeSecondHop ? 2 : 1,
      complete: graphNeighborhoodForcedLimitReason ? false : includeSecondHop,
      limit_reasons: graphNeighborhoodForcedLimitReason ? [graphNeighborhoodForcedLimitReason] : includeSecondHop ? [] : ["depth"],
      limits: { max_depth: 5, max_nodes: 200, max_edges: 500 },
      counts: { nodes: nodes.length, edges: edges.length },
      nodes,
      edges,
    }),
  };
}

if (!existsSync(join(DIST, "index.html"))) {
  fail(`dist not built (${DIST}/index.html missing) — run \`vite build\` first`);
  process.exit(1);
}

// --- in-process static server for dist/ ---
async function handleSmokeRequest(req, res) {
  try {
    let p = decodeURIComponent((req.url || "/").split("?")[0]);
    if (p.startsWith("/api/secrets")) secretRequestLog.push(`${req.method} ${p}`);
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS).end();
      return;
    }
    if (p === "/__smoke/author-avatar.svg") {
      res.writeHead(200, { "Content-Type": "image/svg+xml", ...CORS_HEADERS })
        .end('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="16" fill="#55c4e8"/></svg>');
      return;
    }
    if (p === "/api/range") {
      rangeRequestCount += 1;
      rangeRequestLog.push(req.url || "/api/range");
      const delayMs = rangeResponseDelayMs;
      if (delayMs > 0) await sleep(delayMs);
      if (res.destroyed) {
        rangeStoppedLog.push(req.url);
        return;
      }
      if (rangeFails) {
        res.writeHead(500, JSON_HEADERS).end(JSON.stringify({ error: "smoke_range_failed" }));
        return;
      }
      const rawBody = await readFile(join(DIST, "contract.json"));
      const response = rangeProjection(rawBody, req.url || "/api/range");
      res.writeHead(response.status, JSON_HEADERS).end(response.body);
      return;
    }
    if (p === "/api/graph-neighborhood") {
      graphNeighborhoodRequestCount += 1;
      graphNeighborhoodRequestUrls.push(req.url || "/api/graph-neighborhood");
      const requestUrl = new URL(req.url || "/api/graph-neighborhood", `http://127.0.0.1:${HTTP_PORT}`);
      const requestDepth = Number(requestUrl.searchParams.get("depth") || 1);
      if (graphNeighborhoodDelayDepth === requestDepth && graphNeighborhoodDelayMs > 0) await sleep(graphNeighborhoodDelayMs);
      if (graphNeighborhoodFailOnce) {
        graphNeighborhoodFailOnce = false;
        res.writeHead(404, JSON_HEADERS).end(JSON.stringify({ error: "smoke_graph_neighborhood_failed" }));
        return;
      }
      const rawBody = await readFile(join(DIST, "contract.json"));
      const response = graphNeighborhoodProjection(rawBody, req.url || "/api/graph-neighborhood");
      res.writeHead(response.status, JSON_HEADERS).end(response.body);
      return;
    }
    // The per-file breakdown the Commits rail asks for when its Settings toggle
    // is on. The real route reaches a provider (src/server/commit-files.ts); the
    // smoke answers a deterministic payload so the block's READY state — the
    // directory tree, the rows and the total — is rendered rather than reduced
    // to its "no breakdown" line. Deep and wide on purpose: the tree must prove
    // it renders whole rather than inside a fixed-height window.
    if (p === "/api/commit-files") {
      commitFilesRequestCount += 1;
      const requestUrl = new URL(req.url || "/api/commit-files", `http://127.0.0.1:${HTTP_PORT}`);
      const requestedSha = requestUrl.searchParams.get("sha") || "";
      commitFilesLastRequestedSha = requestedSha;
      const files = SMOKE_COMMIT_FILE_PATHS.map((path, index) => ({
        path: index === 0 ? `README-${requestedSha.slice(0, 8)}.md` : path,
        status: index === 0 ? "added" : index === 1 ? "removed" : index === 2 ? "renamed" : "modified",
        additions: (index + 1) * 3,
        deletions: index % 4,
      }));
      res.writeHead(200, JSON_HEADERS).end(
        JSON.stringify({
          source_id: requestUrl.searchParams.get("source_id") || "",
          project_path: requestUrl.searchParams.get("project_path") || "",
          sha: requestedSha,
          files,
          total: files.reduce(
            (acc, file) => ({ additions: acc.additions + file.additions, deletions: acc.deletions + file.deletions }),
            { additions: 0, deletions: 0 },
          ),
          total_scope: "listed",
          truncated: false,
        }),
      );
      return;
    }
    if (p === "/__smoke/contract-count") {
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ contractRequests: contractRequestCount }));
      return;
    }
    if (p === "/__smoke/range-count") {
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ rangeRequests: rangeRequestCount }));
      return;
    }
    if (p === "/__smoke/graph-neighborhood-count") {
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ graphNeighborhoodRequests: graphNeighborhoodRequestCount, urls: graphNeighborhoodRequestUrls }));
      return;
    }
    if (p === "/__smoke/graph-neighborhood-control") {
      const url = new URL(req.url || "/__smoke/graph-neighborhood-control", `http://127.0.0.1:${HTTP_PORT}`);
      const requestedDelayMs = url.searchParams.get("delayMs");
      let nextDelayMs;
      switch (requestedDelayMs) {
        case null:
        case "":
        case "0":
          nextDelayMs = 0;
          break;
        case "700":
          nextDelayMs = 700;
          break;
        default:
          res.writeHead(400, JSON_HEADERS).end(JSON.stringify({ error: "invalid_delay_ms", graphNeighborhoodDelayMs }));
          return;
      }
      graphNeighborhoodFailOnce = url.searchParams.get("fail") === "1";
      graphNeighborhoodDelayDepth = url.searchParams.has("delayDepth") ? Number(url.searchParams.get("delayDepth")) : null;
      graphNeighborhoodDelayMs = nextDelayMs;
      graphNeighborhoodForcedLimitReason = ["depth", "nodes", "edges"].includes(url.searchParams.get("limit")) ? url.searchParams.get("limit") : null;
      graphNeighborhoodIgnoreScope = url.searchParams.get("oldServer") === "1";
      graphNeighborhoodTrackedOnly = url.searchParams.get("trackedOnly") === "1";
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({
        graphNeighborhoodFailOnce,
        graphNeighborhoodDelayDepth,
        graphNeighborhoodDelayMs,
        graphNeighborhoodForcedLimitReason,
        graphNeighborhoodIgnoreScope,
        graphNeighborhoodTrackedOnly,
      }));
      return;
    }
    if (p === "/__smoke/activity-daily-count") {
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ activityDailyRequests: activityDailyRequestCount }));
      return;
    }
    if (p === "/__smoke/live-snapshot-count") {
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({
        liveSnapshotRequests: liveSnapshotRequestCount,
        liveSnapshotUrls: liveSnapshotRequestUrls,
      }));
      return;
    }
    if (p === "/__smoke/capabilities-count") {
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ capabilitiesRequests: capabilitiesRequestCount }));
      return;
    }
    if (p === "/__smoke/first-paint") {
      const url = new URL(req.url || "/__smoke/first-paint", `http://127.0.0.1:${HTTP_PORT}`);
      const indexHtml = await readFile(join(DIST, "index.html"), "utf8");
      const scriptSource = firstPaintScriptFromHtml(indexHtml);
      if (!scriptSource) {
        res.writeHead(500, JSON_HEADERS).end(JSON.stringify({ error: "missing_first_paint_script" }));
        return;
      }
      const marker = (url.searchParams.get("marker") || "default").replace(/[^A-Za-z0-9._:-]/g, "_");
      const stored = url.searchParams.get("stored");
      const seed =
        url.searchParams.get("storage") === "throw"
          ? "Storage.prototype.getItem = function () { throw new Error('storage blocked'); };"
          : stored
            ? `localStorage.setItem("symphony-board:theme", ${JSON.stringify(stored)});`
            : 'localStorage.removeItem("symphony-board:theme");';
      res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" }).end(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="theme-color" content="#030b22" />
    <script>${seed}</script>
    <script>${scriptSource}</script>
  </head>
  <body>first-paint-probe:${marker}</body>
</html>`);
      return;
    }
    if (p === "/__smoke/live-large") {
      const url = new URL(req.url || "/__smoke/live-large", `http://127.0.0.1:${HTTP_PORT}`);
      liveSnapshotLarge = url.searchParams.get("enabled") !== "0";
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ liveSnapshotLarge }));
      return;
    }
    // A minimal mock of the live receiver's snapshot surface, so the headless
    // render exercises the #/live page's seed path. The browser EventSource
    // stream itself is not mocked here (CDP has no SSE server to point at), but
    // the snapshot seed renders the feed rows and the connection status, which
    // is what this smoke asserts. `live-snapshot/1` schema + a finite max_seq
    // match fetchLiveSnapshot's validation.
    if (p === "/api/live-snapshot") {
      liveSnapshotRequestCount += 1;
      liveSnapshotRequestUrls.push(req.url || "/api/live-snapshot");
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify(liveSnapshotMock()));
      return;
    }
    if (p === "/api/capabilities") {
      capabilitiesRequestCount += 1;
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify(CAPABILITIES_MOCK));
      return;
    }
    if (p === "/api/stats") {
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify(STORE_STATS_MOCK));
      return;
    }
    if (p === "/api/activity-daily") {
      activityDailyRequestCount += 1;
      const rawBody = await readFile(join(DIST, "contract.json"));
      const env = parseInflatedContract(rawBody);
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ activity_daily: env.activity_daily ?? null }));
      return;
    }
    if (p === "/api/logs") {
      const after = Number(new URL(req.url, "http://smoke.local").searchParams.get("after") || 0);
      const entries = Number.isFinite(after) && after > 0 ? DAEMON_LOG_MOCK.filter((e) => e.seq > after) : DAEMON_LOG_MOCK;
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ enabled: true, entries, latest_seq: DAEMON_LOG_MOCK.length, capacity: 1000 }));
      return;
    }
    if (p === "/api/sync-control") {
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ enabled: true, sources: await syncSources(), current: syncMock.current, last: syncMock.last, paused_full: syncMock.pause, interval_seconds: 120, full_every: 30, full_interval_seconds: 3600 }));
      return;
    }
    if (p === "/api/sync-runs/current") {
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ current: syncMock.current }));
      return;
    }
    if (p === "/api/sync-runs/last") {
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ last: syncMock.last }));
      return;
    }
    if (p === "/api/sync-runs" && req.method === "POST") {
      const raw = await readBody(req);
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        body = {};
      }
      startSyncMock(body);
      res.writeHead(202, JSON_HEADERS).end(JSON.stringify({ current: syncMock.current }));
      return;
    }
    if (p === "/api/config") {
      if (req.method === "PUT") {
        const raw = await readBody(req);
        try {
          configMock.doc = JSON.parse(raw);
        } catch {
          res.writeHead(400, JSON_HEADERS).end(JSON.stringify({ error: "bad_request", message: "request body is not valid JSON" }));
          return;
        }
        res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ ok: true, config: configMock.doc }));
        return;
      }
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ enabled: true, config: await configMockDoc(), error: null }));
      return;
    }
    if (p === "/api/secrets/validate" && req.method === "POST") {
      secretValidationRequestCount += 1;
      const raw = await readBody(req);
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        body = {};
      }
      if (body.source_id === "github:github.com" && body.env === "GITHUB_TOKEN" && typeof body.value === "string" && body.value.trim()) {
        res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ ok: true, source_id: body.source_id, env: body.env, provider: "github", account: "smoke", project_path: "sympoies/symphony-board" }));
        return;
      }
      res.writeHead(422, JSON_HEADERS).end(JSON.stringify({ ok: false, source_id: body.source_id ?? "", env: body.env ?? "", provider: "github", error: "invalid_token", message: "invalid smoke token" }));
      return;
    }
    if (p === "/api/secrets") {
      if (req.method === "PUT") {
        const raw = await readBody(req);
        let body = {};
        try {
          body = JSON.parse(raw || "{}");
        } catch {
          body = {};
        }
        if (body.env) configMock.secrets[body.env] = body.value !== null;
        res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ ok: true, env: body.env ?? "", set: body.value !== null }));
        return;
      }
      const doc = await configMockDoc();
      const secrets = {};
      for (const s of doc.sources) {
        for (const env of configCredentialEnvs(s)) {
          secrets[env] = configMock.secrets[env] ?? (!STANDALONE_SMOKE && env === "GITHUB_TOKEN");
        }
      }
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ enabled: true, writable: true, secrets }));
      return;
    }
    if (p === "/") p = "/index.html";
    const file = normalize(join(DIST, p));
    if (!file.startsWith(DIST)) {
      res.writeHead(403).end();
      return;
    }
    const rawBody = await readFile(file);
    const isContract = file === join(DIST, "contract.json");
    if (isContract) contractRequestCount += 1;
    if (isContract && contractResponseDelayMs > 0) await sleep(contractResponseDelayMs);
    const body = isContract ? inflateActivityContract(rawBody) : rawBody;
    const ext = file.slice(file.lastIndexOf("."));
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", ...CORS_HEADERS }).end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
}

function listen(serverToStart, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    serverToStart.once("error", onError);
    serverToStart.listen(port, "127.0.0.1", () => {
      serverToStart.off("error", onError);
      resolve();
    });
  });
}

const server = createServer(handleSmokeRequest);
const standaloneApiServer = STANDALONE_SMOKE ? createServer(handleSmokeRequest) : null;
await listen(server, HTTP_PORT);
if (standaloneApiServer) await listen(standaloneApiServer, STANDALONE_API_PORT);

// --- launch headless Chrome ---
const userDataDir = mkdtempSync(join(tmpdir(), "sb-render-"));
const chrome = spawn(
  chromeBinary(),
  [
    "--headless=new", "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage",
    // The hover probes exercise a desktop pointer, including on headless Linux.
    "--blink-settings=primaryHoverType=2,availableHoverTypes=2",
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${CDP_PORT}`, "--remote-allow-origins=*",
    "about:blank",
  ],
  { stdio: "ignore" },
);

function cleanup() {
  try { chrome.kill("SIGKILL"); } catch {}
  try { server.close(); } catch {}
  try { standaloneApiServer?.close(); } catch {}
  try { rmSync(userDataDir, { recursive: true, force: true }); } catch {}
}

try {
  const runDeadline = Date.now() + RUN_MS;
  // Startup only: this one IS a single deadline on purpose, because it covers a
  // single event -- Chrome publishing its first page target.
  // wait for a page target
  const deadline = Date.now() + DEADLINE_MS;
  let wsUrl = null;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
    } catch {}
    await sleep(200);
  }
  if (!wsUrl) throw new Error("Chrome DevTools page target never appeared");

  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  const consoleErrors = [];
  const exceptions = [];
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const i = ++id;
      pending.set(i, { res, rej });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result);
      return;
    }
    // A page left with unsaved edits asks before it unloads, and that dialog
    // blocks every later CDP call (a navigation included) until it is answered.
    if (m.method === "Page.javascriptDialogOpening") {
      void send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
      return;
    }
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
      consoleErrors.push((m.params.args || []).map((a) => a.value ?? a.description ?? "").join(" "));
    }
    if (m.method === "Runtime.exceptionThrown") {
      const e = m.params.exceptionDetails;
      exceptions.push(e?.exception?.description || e?.text || "exception");
    }
  });
  await new Promise((res, rej) => {
    ws.addEventListener("open", res);
    ws.addEventListener("error", () => rej(new Error("CDP websocket error")));
  });
  await send("Runtime.enable");
  await send("Page.enable");

  // A wait that gives up is recorded rather than swallowed. Silence is what
  // made the shared-deadline bug expensive: the probe downstream just reads an
  // unrendered page and reports `found: false`, which looks like a defect on
  // that page instead of a harness that stopped waiting.
  const waitTimeouts = [];
  const noteTimeout = (kind, expr) => {
    waitTimeouts.push(`${kind}: ${String(expr).replace(/\s+/g, " ").slice(0, 120)}`);
  };

  // wait for some DOM matching `readyExpr` to render, then return body HTML
  const waitHtml = async (readyExpr, waitMs = WAIT_MS) => {
    const until = waitDeadline(Date.now(), waitMs, runDeadline);
    let h = "";
    while (Date.now() < until) {
      const r = await send("Runtime.evaluate", { expression: `${readyExpr} ? document.body.innerHTML : ''`, returnByValue: true });
      h = r.result.value || "";
      if (h.length > 200) return h;
      await sleep(250);
    }
    noteTimeout("waitHtml", readyExpr);
    return h;
  };
  const waitValue = async (expr, waitMs = WAIT_MS) => {
    const until = waitDeadline(Date.now(), waitMs, runDeadline);
    let value = null;
    while (Date.now() < until) {
      const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true });
      value = r.result.value ?? null;
      if (value) return value;
      await sleep(50);
    }
    noteTimeout("waitValue", expr);
    return value;
  };
  if (STANDALONE_SMOKE) {
    await send("Runtime.evaluate", { expression: "try { localStorage.clear(); } catch (e) {}", returnByValue: true });
    await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/` });
    const setupHtml = await waitHtml("location.hash === '#/settings?tab=sources' && document.querySelector('.settings-config') && document.querySelector('.config-token-missing')");
    const setupState = (await send("Runtime.evaluate", {
      expression: `(() => {
        const pageTabs = Array.from(document.querySelectorAll('.page-tabs .tab')).map((el) => el.textContent?.trim() || '');
        const settingsTabs = Array.from(document.querySelectorAll('.settings-tabs .settings-tab')).map((el) => el.textContent?.trim() || '');
        const h3s = Array.from(document.querySelectorAll('.settings-page h3')).map((el) => el.textContent?.trim() || '');
        return {
          hash: location.hash,
          pageTabs,
          settingsTabs,
          tokenMissing: !!document.querySelector('.config-token-missing'),
          missingBadge: document.body.innerText.includes('credentials missing'),
          tokenInput: !!document.querySelector('.config-token-env input[type="password"]'),
          sourceCount: document.querySelectorAll('.config-source').length,
          liveTab: !!document.querySelector('.tab-live') || pageTabs.includes('Live'),
          hasLiveControls: h3s.includes('Live tab'),
          syncCadence: document.body.innerText.includes('Background sync'),
        };
      })()`,
      returnByValue: true,
    })).result.value || {};
    await waitValue(`(() => {
      const input = document.querySelector('.config-token-env input[type="password"]');
      if (!input) return null;
      input.focus();
      return document.activeElement === input;
    })()`);
    await send("Input.insertText", { text: "ghp_smoke_valid" });
    await waitValue(`(() => {
      const button = document.querySelector('.config-token-env button.toggle');
      if (!button || button.disabled) return null;
      return true;
    })()`);
    await send("Runtime.evaluate", { expression: "document.querySelector('.config-token-env button.toggle')?.click()", returnByValue: true });
    await sleep(500);
    const postClickState = (await send("Runtime.evaluate", {
      expression: `(() => {
        const tokenButton = document.querySelector('.config-token-env button.toggle');
        const tokenInput = document.querySelector('.config-token-env input[type="password"]');
        const saveButton = document.querySelector('.config-save-button');
        return {
          hash: location.hash,
          tokenButtonText: tokenButton?.textContent?.trim() || '',
          tokenButtonDisabled: tokenButton ? tokenButton.disabled : null,
          tokenInputLength: tokenInput?.value?.length ?? null,
          tokenError: document.querySelector('.config-token-env .config-error')?.textContent?.trim() || '',
          saveButtonDisabled: saveButton ? saveButton.disabled : null,
          saveButtonText: saveButton?.textContent?.trim() || '',
        };
      })()`,
      returnByValue: true,
    })).result.value || {};
    const unlockState = await waitValue(`(() => {
      if (!location.hash.startsWith('#/activity') || !document.querySelector('.activity-page')) return null;
      const pageTabs = Array.from(document.querySelectorAll('.page-tabs .tab')).map((el) => el.textContent?.trim() || '');
      return {
        hash: location.hash,
        hasActivity: true,
        liveTab: !!document.querySelector('.tab-live') || pageTabs.includes('Live'),
        settingsLocked: !!document.querySelector('.page-tabs-locked'),
      };
    })()`);
    const unlockOk = unlockState?.hasActivity === true && unlockState?.hash?.startsWith("#/activity");
    const saveOk = secretValidationRequestCount === 1 && configMock.secrets.GITHUB_TOKEN === true;
    await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/#/settings?tab=sources` });
    const configuredSettingsState = await waitValue(`(() => {
      const settingsPage = document.querySelector('.settings-page');
      const activityPage = document.querySelector('.activity-page');
      if (!settingsPage && !activityPage) return null;
      const pageTabs = Array.from(document.querySelectorAll('.page-tabs .tab')).map((el) => el.textContent?.trim() || '');
      return {
        hash: location.hash,
        settingsPage: !!settingsPage,
        settingsConfig: !!document.querySelector('.settings-config'),
        activityPage: !!activityPage,
        tokenMissing: !!document.querySelector('.config-token-missing'),
        settingsLocked: !!document.querySelector('.page-tabs-locked'),
        pageTabs,
      };
    })()`);
    const postWaitState = (await send("Runtime.evaluate", {
      expression: `(() => {
        const tokenButton = document.querySelector('.config-token-env button.toggle');
        const tokenInput = document.querySelector('.config-token-env input[type="password"]');
        return {
          hash: location.hash,
          tokenButtonText: tokenButton?.textContent?.trim() || '',
          tokenButtonDisabled: tokenButton ? tokenButton.disabled : null,
          tokenInputLength: tokenInput?.value?.length ?? null,
          tokenError: document.querySelector('.config-token-env .config-error')?.textContent?.trim() || '',
          bodyText: document.body.innerText.slice(0, 500),
        };
      })()`,
      returnByValue: true,
    })).result.value || {};
    const checks = [
      [setupHtml.length > 200, "standalone: setup screen rendered"],
      [setupState.hash === "#/settings?tab=sources", `standalone: missing PAT lands on Settings -> Sources (${setupState.hash || "empty"})`],
      [JSON.stringify(setupState.pageTabs) === JSON.stringify(["Settings"]), `standalone: setup lock exposes only Settings tab (${JSON.stringify(setupState.pageTabs || [])})`],
      [JSON.stringify(setupState.settingsTabs) === JSON.stringify(["Sources"]), `standalone: setup lock exposes only Sources sub-tab (${JSON.stringify(setupState.settingsTabs || [])})`],
      [setupState.sourceCount === 1 && setupState.tokenMissing === true && setupState.missingBadge === true && setupState.tokenInput === true, `standalone: missing PAT is highlighted (${JSON.stringify(setupState)})`],
      [setupState.hasLiveControls === false && setupState.liveTab === false, "standalone: Live controls and tab are absent during setup"],
      [setupState.syncCadence === true, "standalone: sync cadence controls render in Sources"],
      [unlockOk, unlockOk ? `standalone: validated PAT unlocks to Activity (${unlockState.hash})` : `standalone: validated PAT unlocks to Activity (${JSON.stringify(unlockState || {})}; post-click=${JSON.stringify(postClickState)}; post-wait=${JSON.stringify(postWaitState)}; secret-requests=${JSON.stringify(secretRequestLog)})`],
      [unlockState?.liveTab === false && unlockState?.settingsLocked === false, `standalone: unlocked chrome remains non-Live and no longer locked (${JSON.stringify(unlockState || {})})`],
      [saveOk, saveOk ? "standalone: Set token validated once and saved" : `standalone: Set token validated once and saved (${secretValidationRequestCount}; post-click=${JSON.stringify(postClickState)}; post-wait=${JSON.stringify(postWaitState)}; secret-requests=${JSON.stringify(secretRequestLog)})`],
      [configuredSettingsState?.hash === "#/settings?tab=sources" && configuredSettingsState?.settingsConfig === true && configuredSettingsState?.activityPage === false && configuredSettingsState?.settingsLocked === false && configuredSettingsState?.tokenMissing === false, `standalone: configured cold start preserves Settings -> Sources (${JSON.stringify(configuredSettingsState || {})})`],
      [liveSnapshotRequestCount === 0, `standalone: no Live snapshot probe (${liveSnapshotRequestCount})`],
      [consoleErrors.length === 0, `standalone: no console errors (${consoleErrors.length})`],
      [exceptions.length === 0, `standalone: no uncaught exceptions (${exceptions.length})`],
    ];
    let ok = true;
    for (const [pass, label] of checks) {
      console.log(`  ${pass ? "✓" : "✗"} ${label}`);
      if (!pass) ok = false;
    }
  consoleErrors.slice(0, 5).forEach((e) => console.error("    console.error:", e.slice(0, 200)));
    exceptions.slice(0, 5).forEach((e) => console.error("    exception:", e.slice(0, 200)));
    if (!ok) fail("one or more standalone render assertions failed");
    else console.log("render-smoke PASS: standalone setup rendered cleanly");
  } else {
  let firstPaintProbeSeq = 0;
  const firstPaintProbe = async ({ scheme, stored = "", storage = "" }) => {
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
    const marker = `probe-${++firstPaintProbeSeq}`;
    const params = new URLSearchParams();
    params.set("marker", marker);
    if (stored) params.set("stored", stored);
    if (storage) params.set("storage", storage);
    await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/__smoke/first-paint?${params}` });
    return await waitValue(`(() => {
      if (location.pathname !== "/__smoke/first-paint") return null;
      if (new URLSearchParams(location.search).get("marker") !== ${JSON.stringify(marker)}) return null;
      if (document.body?.textContent?.trim() !== ${JSON.stringify(`first-paint-probe:${marker}`)}) return null;
      return {
        theme: document.documentElement.dataset.theme || '',
        colorScheme: document.documentElement.style.colorScheme || '',
        themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute('content') || '',
      };
    })()`);
  };
  const firstPaintSystemDark = await firstPaintProbe({ scheme: "dark" });
  const firstPaintStorageBlockedLight = await firstPaintProbe({ scheme: "light", storage: "throw" });
  const firstPaintStoredLight = await firstPaintProbe({ scheme: "dark", stored: "light" });
  const firstPaintStoredDark = await firstPaintProbe({ scheme: "light", stored: "dark" });
  const firstPaintLegacyPaper = await firstPaintProbe({ scheme: "dark", stored: "paper" });
  const firstPaintLegacyNightOwl = await firstPaintProbe({ scheme: "light", stored: "night-owl" });
  await send("Runtime.evaluate", { expression: "try { localStorage.clear(); } catch (e) {}", returnByValue: true });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/` });

  const textOf = async (selector) =>
    (await send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(selector)})?.innerText || ''`, returnByValue: true })).result.value || "";
  const outboundChecks = [];
  const destinationMenuChecks = [];
  const captureDestinationMenus = async (screen) => {
    const original = (await send("Runtime.evaluate", {
      expression: "({ width: innerWidth, height: innerHeight, x: scrollX, y: scrollY })", returnByValue: true,
    })).result.value;
    for (const width of [360, 412, 1440]) {
      await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(160);
      const result = (await send("Runtime.evaluate", {
        expression: `(async () => {
          const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
          const scrolls = [...document.querySelectorAll('*')].filter(el => el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth)
            .map(el => [el, el.scrollLeft, el.scrollTop]);
          const menus = [...document.querySelectorAll('.rank-entity-menu')];
          const observed = [];
          for (const menu of menus) {
            const summary = menu.querySelector(':scope > summary');
            if (!summary) continue;
            const row = menu.closest('.live-rank-item');
            const tip = menu.closest('.rank-name-tip');
            const previousNameTip = row?.dataset.nameTip;
            const fixtureTip = ${JSON.stringify(screen === "Commits")} && !!tip && summary.getAttribute('aria-label') === 'Choose provider destination for main';
            const fixtureName = fixtureTip ? row?.querySelector('.live-rank-footer .live-rank-name') : null;
            const previousNameStyle = fixtureName?.getAttribute('style');
            const previousTipStyle = fixtureTip ? tip.getAttribute('style') : null;
            if (fixtureTip) {
              // This required case owns its clipping precondition: a short name
              // must not depend on fonts, layout or a visibility transition.
              if (fixtureName) {
                fixtureName.style.width = '8px';
                fixtureName.style.maxWidth = '8px';
                fixtureName.style.whiteSpace = 'nowrap';
              }
              tip.style.width = '64px';
              tip.style.maxWidth = '64px';
              tip.style.transition = 'none';
            }
            if (tip && row) {
              // Focus the visible footer disclosure first. The row's measurement
              // can suppress its tip, so explicitly expose the full-name surface
              // whose overflow escape this regression protects.
              row.querySelector('.live-rank-footer > .rank-entity-menu > summary')?.focus();
              row.dataset.nameTip = 'show';
            } else row?.querySelector('button')?.focus();
            await frame();
            if (fixtureTip && row) row.dataset.nameTip = 'show';
            const restoreTip = () => {
              if (!tip || !row) return;
              if (previousNameTip === undefined) delete row.dataset.nameTip;
              else row.dataset.nameTip = previousNameTip;
              if (fixtureName) {
                if (previousNameStyle === null) fixtureName.removeAttribute('style');
                else fixtureName.setAttribute('style', previousNameStyle);
              }
              if (fixtureTip) {
                if (previousTipStyle === null) tip.removeAttribute('style');
                else tip.setAttribute('style', previousTipStyle);
              }
            };
            if (!summary.getBoundingClientRect().width || getComputedStyle(summary).visibility === 'hidden') { restoreTip(); continue; }
            summary.scrollIntoView({ block: 'center', inline: 'nearest' });
            summary.focus();
            if (tip && row) row.dataset.nameTip = 'show';
            menu.open = true;
            await frame(); await frame();
            const panel = menu.querySelector('.rank-entity-destinations');
            const link = panel.querySelector('a');
            const beforeScroll = link?.getBoundingClientRect();
            // The phone rail can sit at the document's bottom before opening.
            // Scroll the document to the expanded link, without scrolling the
            // tip's clipping box (which would hide an overflow-rule regression).
            if (tip && beforeScroll && beforeScroll.bottom > innerHeight - 8) {
              scrollBy(0, beforeScroll.bottom - innerHeight + 8);
              await frame(); await frame();
            }
            const rect = panel.getBoundingClientRect();
            const linkRect = link?.getBoundingClientRect();
            const target = linkRect ? document.elementFromPoint(linkRect.left + linkRect.width / 2, linkRect.top + linkRect.height / 2) : null;
            observed.push({ label: summary.getAttribute('aria-label'), nameTip: !!tip,
              fixtureLabelClipped: fixtureTip ? !!fixtureName && fixtureName.scrollWidth > fixtureName.clientWidth + 1 : undefined,
              left: rect.left, right: rect.right, width: rect.width,
              viewport: document.documentElement.clientWidth, overflow: panel.scrollWidth - panel.clientWidth,
              linkTop: linkRect?.top, linkBottom: linkRect?.bottom, hitTarget: target?.className,
              reachable: !!link && (target === link || link.contains(target)) });
            menu.open = false;
            summary.blur();
            restoreTip();
            await frame();
          }
          for (const [el, x, y] of scrolls) { el.scrollLeft = x; el.scrollTop = y; }
          return { observed };
        })()`, awaitPromise: true, returnByValue: true,
      })).result.value || {};
      const rows = result.observed || [];
      const mainPresent = screen !== 'Commits' || rows.some(row => row.label === 'Choose provider destination for main');
      const tipMainPresent = screen !== 'Commits' || rows.some(row => row.nameTip && row.fixtureLabelClipped && row.label === 'Choose provider destination for main');
      destinationMenuChecks.push([mainPresent && tipMainPresent && rows.every(row => row.left >= 7.5 && row.right <= row.viewport - 7.5 && row.overflow <= 1 && row.reachable),
        `${screen}: qualified destination menus fit the viewport gutter and expose reachable labels at ${width}px (${JSON.stringify(result)})`]);
    }
    await send("Emulation.setDeviceMetricsOverride", { width: original.width, height: original.height, deviceScaleFactor: 1, mobile: false });
    await sleep(160);
    await send("Runtime.evaluate", { expression: `scrollTo(${original.x}, ${original.y})` });
  };
  const captureOutboundLinks = async (screen, selectors) => {
    const result = (await send("Runtime.evaluate", {
      expression: `(() => {
        const selectors = ${JSON.stringify(selectors)};
        const links = selectors.flatMap(selector => [...document.querySelectorAll(selector)]);
        const missing = selectors.filter(selector => !document.querySelector(selector));
        const bad = links.filter(link => link.tagName !== 'A' || !/^https?:/.test(link.href) ||
          link.target !== '_blank' || !link.rel.includes('noopener') || !link.rel.includes('noreferrer') ||
          link.closest('button') || link.closest('[aria-hidden="true"]'));
        const link = links[0];
        const before = location.hash;
        const selection = () => [...document.querySelectorAll('[aria-pressed="true"], .commit-row-selected, .live-event-selected')].map(el => el.className).join('|');
        const selectedBefore = selection();
        let shortcutPropagated = false;
        if (link) {
          window.addEventListener('click', event => event.preventDefault(), { capture: true, once: true });
          link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          const onShortcut = () => { shortcutPropagated = true; };
          window.addEventListener('keydown', onShortcut);
          link.dispatchEvent(new KeyboardEvent('keydown', { key: 'F9', bubbles: true }));
          window.removeEventListener('keydown', onShortcut);
        }
        return { count: links.length, missing, bad: bad.map(link => link.outerHTML.slice(0, 200)),
          independent: location.hash === before && selection() === selectedBefore, shortcutPropagated,
          destinations: [...new Set(links.map(link => link.getAttribute('href')))].slice(0, 8) };
      })()`, returnByValue: true,
    })).result.value || {};
    outboundChecks.push([result.count > 0 && result.missing?.length === 0 && result.bad?.length === 0 && result.independent === true && result.shortcutPropagated === true,
      `${screen}: shared outbound links have safe destinations, new-tab attributes, accessible targets and independent selection (${JSON.stringify(result)})`]);
    await captureDestinationMenus(screen);
  };
  const titleLinkHitTargets = [];
  const captureTitleLinkHitTarget = async (surface, linkSelector, containerSelector) => {
    const result = (await send("Runtime.evaluate", {
      expression: `(() => {
        const links = Array.from(document.querySelectorAll(${JSON.stringify(linkSelector)}));
        const candidates = links.map((link) => {
          const container = link.closest(${JSON.stringify(containerSelector)});
          const linkRect = link.getBoundingClientRect();
          const containerRect = container?.getBoundingClientRect();
          const text = (link.textContent || '').replace(/↗/g, '').replace(/\\s+/g, ' ').trim();
          if (!containerRect || !text || linkRect.width <= 0 || linkRect.height <= 0 || containerRect.width <= 0) return null;
          return {
            surface: ${JSON.stringify(surface)},
            text,
            textLength: text.length,
            linkWidth: Math.round(linkRect.width),
            containerWidth: Math.round(containerRect.width),
            trailingGap: Math.round(containerRect.right - linkRect.right),
            fillRatio: Math.round((linkRect.width / containerRect.width) * 1000) / 1000,
          };
        }).filter(Boolean);
        candidates.sort((a, b) => {
          const aShort = a.textLength <= 44 ? 0 : 1;
          const bShort = b.textLength <= 44 ? 0 : 1;
          return aShort - bShort || a.textLength - b.textLength || b.containerWidth - a.containerWidth;
        });
        const picked = candidates[0] || null;
        const hasTextSizedHitTarget = !picked || (picked.trailingGap >= 16 && picked.fillRatio <= 0.92);
        return {
          surface: ${JSON.stringify(surface)},
          found: !!picked,
          ok: hasTextSizedHitTarget,
          picked,
        };
      })()`,
      returnByValue: true,
    })).result.value || { surface, found: false, ok: false, picked: null };
    titleLinkHitTargets.push(result);
    return result;
  };
  // The stat summary collapses behind a disclosure at narrow widths (incl. the
  // headless default window), so expand it before reading its text.
  const statsTextOf = async () => {
    await send("Runtime.evaluate", {
      expression: "(() => { const d = document.querySelector('.stats-disclosure'); if (d && getComputedStyle(d).display !== 'none' && d.getAttribute('aria-expanded') !== 'true') { d.click(); return 'expanded'; } return 'already-visible'; })()",
    });
    await sleep(60);
    return textOf(".stats");
  };
  const rangeRequests = async () =>
    (await send("Runtime.evaluate", {
      expression: "fetch('/__smoke/range-count').then((res) => res.json()).then((body) => body.rangeRequests || 0)",
      awaitPromise: true,
      returnByValue: true,
    })).result.value || 0;
  const activityDailyRequests = async () =>
    (await send("Runtime.evaluate", {
      expression: "fetch('/__smoke/activity-daily-count').then((res) => res.json()).then((body) => body.activityDailyRequests || 0)",
      awaitPromise: true,
      returnByValue: true,
    })).result.value || 0;
  const liveSnapshotRequests = async () =>
    (await send("Runtime.evaluate", {
      expression: "fetch('/__smoke/live-snapshot-count').then((res) => res.json()).then((body) => body.liveSnapshotRequests || 0)",
      awaitPromise: true,
      returnByValue: true,
    })).result.value || 0;
  const capabilitiesRequests = async () =>
    (await send("Runtime.evaluate", {
      expression: "fetch('/__smoke/capabilities-count').then((res) => res.json()).then((body) => body.capabilitiesRequests || 0)",
      awaitPromise: true,
      returnByValue: true,
    })).result.value || 0;
  const waitForCapabilitiesRequests = async (previous, waitMs = WAIT_MS) => {
    const until = waitDeadline(Date.now(), waitMs, runDeadline);
    let count = await capabilitiesRequests();
    while (Date.now() < until && count <= previous) {
      await sleep(50);
      count = await capabilitiesRequests();
    }
    if (count <= previous) noteTimeout("waitForCapabilitiesRequests", `> ${previous}`);
    return count;
  };
  const liveSnapshotState = async () =>
    (await send("Runtime.evaluate", {
      expression: "fetch('/__smoke/live-snapshot-count').then((res) => res.json())",
      awaitPromise: true,
      returnByValue: true,
    })).result.value || {};
  const rangeButtonLabels = async () =>
    (await send("Runtime.evaluate", {
      expression: "Array.from(document.querySelectorAll('.time-range-controls .toggle')).map((el) => el.textContent?.trim() || '')",
      returnByValue: true,
    })).result.value || [];
  const setControlledInput = async (selector, value) => {
    await send("Runtime.evaluate", {
      expression: `(() => {
        const input = document.querySelector(${JSON.stringify(selector)});
        if (!input) return false;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, ${JSON.stringify(value)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`,
      returnByValue: true,
    });
    await sleep(300);
  };

  // The Live tab is OFF by default, so a hashless first open falls back to
  // Activity with NO Live tab in the bar (and — by design — the live-snapshot
  // probe never fires). Capture that first as the opt-out assertion. The tabs also
  // show while the contract loads, so wait for the loaded page.
  const liveOffLanding = await waitValue(`(() => {
    if (!document.querySelector('.page-tabs') || !document.querySelector('.view-chrome')) return null;
    return JSON.stringify({ hash: location.hash, hasLiveTab: !!document.querySelector('.tab-live') });
  })()`);
  const liveSnapshotRequestsBeforeEnable = await liveSnapshotRequests();
  // Then enable the Live tab (and pin it as the default) the way Settings would,
  // and reload so the rest of the smoke exercises the realtime feed.
  await send("Runtime.evaluate", {
    expression: "localStorage.setItem('symphony-board:live-tab-enabled','true'); localStorage.setItem('symphony-board:default-tab','live'); localStorage.removeItem('symphony-board:hidden-event-types'); history.replaceState(history.state, '', location.pathname + location.search); location.reload();",
  });
  await sleep(400);
  // With Live enabled and pinned as the default, a hashless open lands on Live;
  // capture it for the default-route assertion (the Live page is
  // contract-independent and renders immediately). Wait until the receiver probe
  // resolves and the Live tab is active (gated on the async liveAvailable probe).
  const defaultLandingHtml = await waitHtml("document.querySelector('.live-page') && document.querySelector('.tab-live.tab-on')");
  // The cold-start boot splash (index.html) must (a) be PRESENT in the served
  // markup — it is painted before any JS runs, so a build that ships no splash
  // element is caught here — and (b) be REMOVED once a real view is ready (never
  // left covering a usable app: the "frozen / blank" regression).
  const bootSplashServed = (await readFile(join(DIST, "index.html"), "utf8")).includes('id="boot-splash"');
  const bootSplashRemoved = await waitValue("document.getElementById('boot-splash') ? null : 'gone'");
  // #870: a cold start on Commits asks for the slim `commits` range view (the
  // other activity kinds, items, edges, and review threads dominate a long range
  // and the page never reads them). Opening a page that needs the complete
  // envelope must replace the slim env with a complete one rather than render
  // Items from it, and must not request the slim view again. Commits is made the
  // default tab so the cold start lands there instead of on the pinned Live tab.
  await send("Runtime.evaluate", { expression: "localStorage.setItem('symphony-board:default-tab','commits')" });
  await sleep(500);
  const rangeUrlsBeforeSlim = [...rangeRequestLog];
  await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/?slim-range-view=1` });
  await waitHtml("document.querySelector('.commits-page .commit-row')");
  const slimCommitsUrls = [...rangeRequestLog].slice(rangeUrlsBeforeSlim.length);
  // #951: that complete request can take tens of seconds on a phone. The tabs must
  // stay usable meanwhile, and Commits must show the rows it already has.
  rangeResponseDelayMs = 3000;
  await send("Runtime.evaluate", { expression: "location.hash = '#/items'" });
  const itemsLoadingTabs = await waitValue(`(() => {
    if (!document.querySelector('.state-msg')?.textContent.includes('Loading contract')) return null;
    const tabs = Array.from(document.querySelectorAll('.page-tabs a.tab'));
    const active = document.querySelector('.page-tabs .tab-on')?.textContent.trim() || '';
    tabs.find((tab) => tab.textContent.trim() === 'Commits')?.click();
    return { tabs: tabs.length, active };
  })()`) || {};
  await sleep(500);
  const commitsWhileLoading = (await send("Runtime.evaluate", {
    expression: `({
      hash: location.hash,
      rows: document.querySelectorAll('.commits-page .commit-row').length,
      loadingView: !!document.querySelector('.state-msg'),
    })`,
    returnByValue: true,
  })).result.value || {};
  rangeResponseDelayMs = 500;
  await send("Runtime.evaluate", { expression: "location.hash = '#/items'" });
  await waitHtml("document.querySelector('.items-page .item-row')");
  const slimThenItemsUrls = [...rangeRequestLog].slice(rangeUrlsBeforeSlim.length + slimCommitsUrls.length);
  const slimItemsRows = (await send("Runtime.evaluate", { expression: "document.querySelectorAll('.items-page .item-row').length", returnByValue: true })).result.value || 0;
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  await waitHtml("document.querySelector('.commits-page .commit-row')");
  const backToCommitsUrls = [...rangeRequestLog].slice(rangeUrlsBeforeSlim.length + slimCommitsUrls.length + slimThenItemsUrls.length);
  // #975: when that complete request fails, a page that needs it must say so
  // instead of counting the slim env, and Retry must open it. The cache now holds
  // the complete env, so clear it to cold start on the slim view again.
  await send("Storage.clearDataForOrigin", { origin: `http://127.0.0.1:${HTTP_PORT}`, storageTypes: "indexeddb" });
  await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/?slim-range-view=2` });
  await waitHtml("document.querySelector('.commits-page .commit-row')");
  rangeResponseDelayMs = 0;
  rangeFails = true;
  const failedCompletePages = {};
  for (const page of ["items", "reviews"]) {
    await send("Runtime.evaluate", { expression: `location.hash = '#/${page}'` });
    failedCompletePages[page] = await waitValue(`(() => {
      const banner = document.querySelector('[data-testid="range-load-banner"]');
      if (!banner || !document.querySelector('.page-tabs .tab-on[href^="#/${page}"]')) return null;
      return {
        headline: banner.querySelector('.banner-degraded-msg').textContent,
        retry: banner.querySelector('button')?.textContent.trim(),
        tabs: document.querySelectorAll('.page-tabs a.tab').length,
        page: !!document.querySelector('.${page}-page'),
        counts: !!document.querySelector('.view-chrome, .count, .empty'),
      };
    })()`) || {};
  }
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  const commitsAfterFailure = await waitValue("document.querySelectorAll('.commits-page .commit-row').length || null") || 0;
  await send("Runtime.evaluate", { expression: "location.hash = '#/items'" });
  await waitHtml("document.querySelector('.page-tabs .tab-on[href^=\"#/items\"]') && document.querySelector('[data-testid=\"range-load-banner\"]')");
  rangeFails = false;
  await send("Runtime.evaluate", { expression: "document.querySelector('[data-testid=\"range-load-banner\"] button').click()" });
  const retriedItems = await waitValue(`(() => {
    const rows = document.querySelectorAll('.items-page .item-row').length;
    return rows > 0 && !document.querySelector('[data-testid="range-load-banner"]') ? rows : null;
  })()`) || 0;
  // #977: Live reads no range rows, so a cold start there asks for the slim view.
  // Commits uses that running request, and only Items asks for the complete range.
  // The dates are in the route because the default range follows the fixture's old
  // `generated_at` as soon as the first answer arrives, which would ask again.
  await send("Runtime.evaluate", { expression: "localStorage.setItem('symphony-board:default-tab','live')" });
  const firstRange = "from=2026-06-01&to=2026-06-10";
  const openPage = (page) => send("Runtime.evaluate", { expression: `location.hash = '#/${page}?${firstRange}'` });
  const nextRequest = async (count) => {
    for (let i = 0; i < 100 && rangeRequestLog.length === count; i++) await sleep(50);
  };
  // Only the range in the route: the development build asks for the default range
  // twice, and the second request can come after the count.
  const viewsSince = (count) => rangeRequestLog.slice(count).filter((url) => url.includes(firstRange)).map((url) => (url.includes("view=commits") ? "commits" : "complete"));
  let urlsBefore = rangeRequestLog.length;
  rangeResponseDelayMs = 2000;
  await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/?first-range=1` });
  await nextRequest(urlsBefore);
  urlsBefore = rangeRequestLog.length;
  const oldRangeUrl = rangeRequestLog.at(-1);
  const stoppedBefore = rangeStoppedLog.length;
  await openPage("live");
  await nextRequest(urlsBefore);
  await openPage("commits");
  await waitHtml("document.querySelector('.commits-page .commit-row')");
  const viewsForCommits = viewsSince(urlsBefore);
  rangeResponseDelayMs = 0;
  await openPage("items");
  await waitHtml("document.querySelector('.items-page .item-row')");
  const viewsForItems = viewsSince(urlsBefore);
  await send("Runtime.evaluate", { expression: "location.hash = '#/debug?tab=contract'" });
  const pageOpenRows = await waitValue(`(() => {
    const table = [...document.querySelectorAll('.debug-table')].find((el) => el.textContent.includes('first opening of a page'));
    return table ? [...table.querySelectorAll('tbody tr')].map((row) => row.textContent) : null;
  })()`) || [];
  const stoppedUrls = rangeStoppedLog.slice(stoppedBefore);
  const stoppedOldRange = stoppedUrls.includes(oldRangeUrl) && !stoppedUrls.some((url) => url.includes(firstRange));
  // The same on Items, where the old request is a complete one.
  const completeStoppedBefore = rangeStoppedLog.length;
  const completeUrls = [];
  rangeResponseDelayMs = 1500;
  for (const from of ["2026-05-20", "2026-05-10"]) {
    await send("Runtime.evaluate", { expression: `location.hash = '#/items?from=${from}&to=2026-06-10'` });
    let url;
    for (let i = 0; i < 100 && !url; i++) {
      await sleep(50);
      url = rangeRequestLog.slice(urlsBefore).find((entry) => entry.includes(`from=${from}`));
    }
    completeUrls.push(url ?? "");
  }
  await sleep(rangeResponseDelayMs + 500);
  const completeStopped = rangeStoppedLog.slice(completeStoppedBefore);
  const stoppedOldComplete =
    completeUrls.every((url) => url && !url.includes("view=")) &&
    completeStopped.includes(completeUrls[0]) &&
    !completeStopped.includes(completeUrls[1]);
  // A refresh on Live asks for the slim view. When its answer arrives after Items has
  // loaded the complete range, Items must keep its rows. The cache now holds a
  // complete range, so clear it to start slim again.
  rangeResponseDelayMs = 0;
  await send("Storage.clearDataForOrigin", { origin: `http://127.0.0.1:${HTTP_PORT}`, storageTypes: "indexeddb" });
  await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/?first-range=2#/live?${firstRange}` });
  await waitHtml("document.querySelector('.live-page')");
  await openPage("commits");
  await waitHtml("document.querySelector('.commits-page .commit-row')");
  await openPage("live");
  await waitHtml("document.querySelector('.live-page') && document.querySelector('.brand-refresh:not([disabled])')");
  urlsBefore = rangeRequestLog.length;
  rangeResponseDelayMs = 2500;
  await send("Runtime.evaluate", { expression: "document.querySelector('.brand-refresh').click()" });
  await nextRequest(urlsBefore);
  rangeResponseDelayMs = 0;
  await openPage("items");
  const rowsBeforeLateSlim = await waitValue("document.querySelectorAll('.items-page .item-row').length || null") || 0;
  const refreshRunning = (await send("Runtime.evaluate", { expression: "!!document.querySelector('.brand-refresh[disabled]')", returnByValue: true })).result.value;
  await waitValue("document.querySelector('.brand-refresh:not([disabled])') ? true : null");
  await sleep(300);
  const lateSlim = {
    views: viewsSince(urlsBefore),
    refreshRunning,
    rowsBefore: rowsBeforeLateSlim,
    ...(await send("Runtime.evaluate", {
      expression: `({
        rowsAfter: document.querySelectorAll('.items-page .item-row').length,
        loadingView: !!document.querySelector('.state-msg'),
      })`,
      returnByValue: true,
    })).result.value,
  };
  // Back to the Live landing the rest of the run expects.
  await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/` });
  await waitHtml("document.querySelector('.live-page') && document.querySelector('.tab-live.tab-on')");
  // #488: under the range-as-download model the selected range IS the primary
  // download — there is no separate /api/range OVERLAY and no "Loading range…"
  // spinner anymore; a range change re-fetches the primary env stale-while-
  // revalidate. The invariant this still guards (the original intent): a slow
  // range fetch must NOT tear down the app chrome or blank the board behind the
  // full-screen "Loading contract…" gate — the header, tabs, range controls, AND
  // the already-loaded content stay mounted while the new projection streams in.
  // So: land on Activity (the bootstrap converges to the contract's generated_at
  // week and renders rows), then force a fresh /api/range fetch (a wider custom
  // range, not the static 90-day fast-path) with the range API still delayed and
  // capture that in-flight state before it resolves.
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
  await waitHtml("document.querySelector('.activity-row')");
  rangeResponseDelayMs = 600;
  await send("Runtime.evaluate", {
    expression: `(() => {
      const input = document.querySelector('.time-range-controls .date-input');
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      set?.call(input, '2026-05-01');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`,
  });
  const initialRangePending = await waitValue(`(() => {
    // The in-flight window: the new /api/range fetch is pending, env is unchanged,
    // so the (stale) feed is still mounted. Wait until it is, then snapshot.
    const rows = document.querySelectorAll('.activity-row').length;
    if (rows === 0) return null;
    return {
      header: !!document.querySelector('.app-header'),
      tabs: !!document.querySelector('.page-tabs'),
      rangeControls: !!document.querySelector('.time-range-controls'),
      // The loaded content is NOT replaced by the full-screen "Loading contract…"
      // gate while revalidating — the previous projection stays visible.
      contentRetained: !document.querySelector('.state-msg') && rows > 0,
    };
  })()`);
  rangeResponseDelayMs = 0;
  await waitHtml("document.querySelector('.activity-page')");
  // #983: after a failed range load the loaded data (2026-05-01..2026-06-10 here)
  // may not hold the selected days. A range it does not cover shows the error and
  // Retry in place of the page; a range inside it keeps its rows and the banner.
  const openRange = (page, from, extra = "") => send("Runtime.evaluate", { expression: `location.hash = '#/${page}?${extra}from=${from}&to=2026-06-10'` });
  const rangeView = (page) => `(() => {
    const banner = document.querySelector('[data-testid="range-load-banner"]');
    return {
      headline: banner?.querySelector('.banner-degraded-msg').textContent || '',
      retry: banner?.querySelector('button')?.textContent.trim() || '',
      header: !!document.querySelector('.app-header'),
      tabs: document.querySelectorAll('.page-tabs a.tab').length,
      rangeControls: !!document.querySelector('.time-range-controls'),
      page: !!document.querySelector('${page === "graph" ? ".graph-list" : `.${page}-page`}'),
      counts: !!document.querySelector('.count, .empty'),
      rows: document.querySelectorAll('.item-row, .commit-row, .activity-row').length,
    };
  })()`;
  // The view once the failed load of the range just opened is on screen.
  const failedRangeView = async (page, requestsBefore) => {
    await waitValue(`document.querySelector('.page-tabs .tab-on[href^="#/${page}"]') && document.querySelector('[data-testid="range-load-banner"]') ? true : null`);
    for (let i = 0; requestsBefore !== undefined && i < 100 && rangeRequestLog.length === requestsBefore; i++) await sleep(50);
    await sleep(300);
    return (await send("Runtime.evaluate", { expression: rangeView(page), returnByValue: true })).result.value || {};
  };
  const setOffline = (offline) => send("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await openRange("items", "2026-05-01");
  await waitValue("document.querySelectorAll('.items-page .item-row').length === 7 ? true : null");
  await send("Network.enable");
  await setOffline(true);
  const uncoveredOffline = {};
  for (const page of ["items", "commits", "activity"]) {
    await openRange(page, "2026-04-15");
    uncoveredOffline[page] = await failedRangeView(page);
  }
  await openRange("items", "2026-06-01");
  const coveredOffline = await failedRangeView("items");
  // Back online with a server that still fails, so that Retry is what loads the range.
  rangeFails = true;
  await openRange("items", "2026-04-15");
  let requestsBefore = rangeRequestLog.length;
  await setOffline(false);
  const uncoveredServerError = await failedRangeView("items", requestsBefore);
  // A focused graph item does not use the range, so its page stays.
  await openRange("graph", "2026-04-15", `focus=${encodeURIComponent(PROGRAM_TRACKER_REF)}&`);
  const focusedGraphAfterFailure = await failedRangeView("graph");
  await openRange("items", "2026-04-15");
  await failedRangeView("items");
  rangeFails = false;
  await send("Runtime.evaluate", { expression: "document.querySelector('[data-testid=\"range-load-banner\"] button').click()" });
  const uncoveredRetriedRows = await waitValue(`(() => {
    const rows = document.querySelectorAll('.items-page .item-row').length;
    return rows > 0 && !document.querySelector('[data-testid="range-load-banner"]') ? rows : null;
  })()`) || 0;
  // The error belongs to the range that failed: while another range loads after it,
  // the old rows are visible as in any other range change.
  rangeFails = true;
  requestsBefore = rangeRequestLog.length;
  await openRange("items", "2026-04-01");
  const uncoveredBeforeNextRange = await failedRangeView("items", requestsBefore);
  rangeFails = false;
  rangeResponseDelayMs = 2500;
  await openRange("items", "2026-03-20");
  await sleep(500);
  const nextRangePending = (await send("Runtime.evaluate", { expression: rangeView("items"), returnByValue: true })).result.value || {};
  await waitValue("document.querySelector('.items-page .item-row') && !document.querySelector('[data-testid=\"range-load-banner\"]') ? true : null");
  rangeResponseDelayMs = 0;
  await openRange("activity", "2026-04-15");
  await waitHtml("document.querySelector('.activity-row')");
  await sleep(150);
  const activityDailyBeforeFileUpload = await activityDailyRequests();
  rangeResponseDelayMs = 700;
  await send("Runtime.evaluate", { expression: "document.querySelector('.brand-refresh')?.click()" });
  await sleep(50);
  const fileAuthorityUpload = (await send("Runtime.evaluate", {
    expression: `(async () => {
      location.hash = '#/board';
      const input = document.querySelector('input[type="file"]');
      if (!input) return { input: false };
      const env = await fetch('/contract.json').then((res) => res.json());
      env.contract_version = env.contract_version || '4.4.0';
      env.range_query = {
        kind: 'time_range',
        timezone: env.timezone || 'UTC',
        from: '2026-05-01T00:00:00.000Z',
        to: '2026-06-10T23:59:59.999Z',
      };
      env.timezone = 'UTC';
      env.items = Array.isArray(env.items) ? env.items : [];
      env.items = env.items.map((item, index) => ({
        ...item,
        title: 'uploaded-file-sentinel ' + index,
        window_reasons: ['primary'],
      }));
      env.item_window = {
        ...(env.item_window || {}),
        scope: 'boardWindow',
        window: env.item_window?.window || { kind: 'active_since', basis: 'item_updated_at', since: '2026-05-01T00:00:00.000Z', days: null, edge_filter: null },
        primary_items: env.items.length,
        edge_endpoint_items: env.item_window?.edge_endpoint_items || 0,
        activity_target_items: env.item_window?.activity_target_items || 0,
        total_items: env.item_window?.total_items || env.items.length,
        truncated: !!env.item_window?.truncated,
      };
      const dt = new DataTransfer();
      dt.items.add(new File([JSON.stringify(env)], 'uploaded-range-contract.json', { type: 'application/json' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return { input: true, itemCount: env.items.length };
    })()`,
    awaitPromise: true,
    returnByValue: true,
  })).result.value || {};
  const fileAuthorityVisible = await waitValue(`(() => {
    if (!document.body.innerText.includes('uploaded-file-sentinel')) return null;
    return {
      hash: location.hash,
      sentinel: document.body.innerText.includes('uploaded-file-sentinel'),
      hasInlineRangeError: !!document.querySelector('[data-testid="range-load-banner"]'),
    };
  })()`);
  await sleep(900);
  rangeResponseDelayMs = 0;
  const fileAuthorityAfterPending = (await send("Runtime.evaluate", {
    expression: `(() => ({
      sentinel: document.body.innerText.includes('uploaded-file-sentinel'),
      hasBoardCard: !!document.querySelector('.board-lanes .card'),
      hasInlineRangeError: !!document.querySelector('[data-testid="range-load-banner"]'),
    }))()`,
    returnByValue: true,
  })).result.value || {};
  const activityDailyAfterFileUpload = await activityDailyRequests();
  const fileGraphRequestBefore = graphNeighborhoodRequestCount;
  await send("Runtime.evaluate", { expression: "location.hash = '#/graph'" });
  await waitHtml("document.querySelector('.graph-list-card')");
  await send("Runtime.evaluate", { expression: "document.querySelector('.graph-list-card')?.click()" });
  const fileGraphFallbackHtml = await waitHtml("document.querySelector('.graph-focus-load-fallback')");
  const fileGraphFallback = {
    requestDelta: graphNeighborhoodRequestCount - fileGraphRequestBefore,
    labelled: fileGraphFallbackHtml.includes("Full relationship history is unavailable in this static contract"),
    hasFocusedList: fileGraphFallbackHtml.includes("graph-list-back"),
  };
  // Without a server the tracker's program is read from the loaded edges.
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1100, deviceScaleFactor: 1, mobile: false });
  await send("Runtime.evaluate", { expression: `location.hash = '#/graph?focus=${encodeURIComponent(PROGRAM_TRACKER_REF)}'` });
  await waitHtml("document.querySelector('.graph-program-head') && document.querySelectorAll('.react-flow__node [data-program-status]').length === 3");
  const fileGraphProgram = (await send("Runtime.evaluate", {
    expression: `(() => ({
      head: document.querySelector('.graph-program-head')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
      children: [...document.querySelectorAll('.react-flow__node')]
        .map((node) => ({ id: (node.getAttribute('data-id') || '').split('|').pop(), left: Math.round(node.getBoundingClientRect().left), status: node.querySelector('[data-program-status]')?.getAttribute('data-program-status') || null }))
        .filter((node) => node.status)
        .sort((a, b) => a.left - b.left)
        .map((node) => node.id + ':' + node.status),
      attached: document.querySelectorAll('.react-flow__node .rf-node-attached').length,
      load: document.querySelector('.graph-focus-load-fallback')?.textContent || '',
    }))()`,
    returnByValue: true,
  })).result.value || {};
  fileGraphProgram.requestDelta = graphNeighborhoodRequestCount - fileGraphRequestBefore;
  // Item facets do not apply to a program read from the loaded edges either.
  // `closed` matches one child only; the facet goes on before the focus, so the
  // change of the side-list candidates does not clear it. (The header is the
  // check: how many columns the fitted canvas leaves in the viewport varies.)
  await send("Runtime.evaluate", { expression: "location.hash = '#/graph?istate=closed'" });
  await waitHtml("document.querySelector('.graph-list-kinds') && !document.querySelector('.graph-list-back')");
  await send("Runtime.evaluate", { expression: `location.hash = '#/graph?focus=${encodeURIComponent(PROGRAM_TRACKER_REF)}&istate=closed'` });
  await waitHtml("document.querySelector('.graph-program-head')?.textContent.includes('item filters do not apply') && document.querySelector('.graph-focus-load-fallback') && document.querySelector('.react-flow__node [data-program-status]')");
  const fileGraphProgramFaceted = (await send("Runtime.evaluate", {
    expression: `(() => ({
      hash: location.hash,
      head: document.querySelector('.graph-program-head')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
      load: document.querySelector('.graph-focus-load-fallback')?.textContent || '',
    }))()`,
    returnByValue: true,
  })).result.value || {};
  fileGraphProgramFaceted.requestDelta = graphNeighborhoodRequestCount - fileGraphRequestBefore;
  await send("Emulation.clearDeviceMetricsOverride");
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
  await sleep(300);
  // Auto-hiding scrollbars: the styled scrollbars are transparent at rest and only
  // paint while their scroller carries `data-scrolling="true"`. A single
  // capture-phase scroll listener flags the scrolled element and clears it after a
  // short idle. Drive it synchronously: clear the flag, assert it is absent at rest,
  // dispatch a scroll on the viewport (target: document -> documentElement) and on an
  // inner scroller, and assert each one is flagged.
  const scrollAutoHide = (await send("Runtime.evaluate", {
    expression: `(() => {
      const root = document.documentElement;
      root.removeAttribute('data-scrolling');
      const restHidden = !root.hasAttribute('data-scrolling');
      document.dispatchEvent(new Event('scroll'));
      const shownOnPageScroll = root.getAttribute('data-scrolling') === 'true';
      const inner = document.querySelector('.activity-list');
      let shownOnInnerScroll = null;
      if (inner) {
        inner.removeAttribute('data-scrolling');
        inner.dispatchEvent(new Event('scroll'));
        shownOnInnerScroll = inner.getAttribute('data-scrolling') === 'true';
      }
      return { restHidden, shownOnPageScroll, hasInner: !!inner, shownOnInnerScroll };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const colorSchemeHints = (await send("Runtime.evaluate", {
    expression: `(() => ({
      colorScheme: document.querySelector('meta[name="color-scheme"]')?.getAttribute('content') || '',
      supportedColorSchemes: document.querySelector('meta[name="supported-color-schemes"]')?.getAttribute('content') || '',
    }))()`,
    returnByValue: true,
  })).result.value || {};
  // #488: the header refresh reloads the PRIMARY env in place — which is now the
  // selected range via /api/range (not ./contract.json, used only for the
  // default-90d / static-deploy fast-path the smoke is not on). So count range
  // requests for the reload assertion, and delay the RANGE response (not the
  // contract one) so the busy refresh glyph is observable mid-load.
  const headerRefreshBefore = await rangeRequests();
  const headerRefreshHashBefore = (await send("Runtime.evaluate", { expression: "location.hash", returnByValue: true })).result.value || "";
  rangeResponseDelayMs = 250;
  const headerRefresh = (await send("Runtime.evaluate", {
    expression: `(() => {
      const btn = document.querySelector('.brand-refresh');
      const idleIcon = btn?.querySelector('.brand-refresh-app-icon');
      btn?.click();
      return {
        title: document.querySelector('.brand h1')?.textContent?.trim() || '',
        hasButton: !!btn,
        hasIdleAppIcon: !!idleIcon,
        idleIconTag: idleIcon?.tagName?.toLowerCase() || '',
        idleIconViewBox: idleIcon?.getAttribute('viewBox') || '',
        label: btn?.getAttribute('aria-label') || '',
        clicked: !!btn,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await sleep(80);
  headerRefresh.hasBusyRefreshGlyph = (await send("Runtime.evaluate", {
    expression: "!!document.querySelector('.brand-refresh .brand-refresh-glyph')",
    returnByValue: true,
  })).result.value === true;
  await sleep(400);
  rangeResponseDelayMs = 0;
  headerRefresh.requestsBefore = headerRefreshBefore;
  headerRefresh.requestsAfter = await rangeRequests();
  headerRefresh.hashBefore = headerRefreshHashBefore;
  headerRefresh.hashAfter = (await send("Runtime.evaluate", { expression: "location.hash", returnByValue: true })).result.value || "";
  headerRefresh.restoredAppIcon = (await send("Runtime.evaluate", {
    expression: "!!document.querySelector('.brand-refresh .brand-refresh-app-icon')",
    returnByValue: true,
  })).result.value === true;
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1100, deviceScaleFactor: 1, mobile: false });
  await sleep(100);
  await send("Runtime.evaluate", { expression: "location.hash = '#/board'" });
  await sleep(300);
  // Page 1 — the full-bleed 5-column board.
  const boardHtml = await waitHtml("document.querySelector('.board-lanes .card')");
  await captureOutboundLinks('Board', ['.board-lanes a.card-repo', '.board-lanes .card-meta a.muted']);
  await captureTitleLinkHitTarget("board card", ".board-lanes .card-title[href]", ".card");
  const boardKindLabelSummary = (await send("Runtime.evaluate", {
    expression: `(() => {
      const lane = document.querySelector('.board-lanes .col-lane-pr');
      const head = lane?.querySelector('.col-head');
      const label = head ? Array.from(head.childNodes)
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent?.replace(/\\s+/g, ' ').trim() || '')
        .filter(Boolean)
        .join(' ')
        .trim() : '';
      return {
        label,
        sub: lane?.querySelector('.col-sub')?.textContent?.trim() || '',
        states: Array.from(lane?.querySelectorAll('.card .card-head .badge:first-child') || [])
          .map((el) => el.textContent?.trim() || ''),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // Column order, and the Trackers lane: open trackers show, closed ones sit
  // behind the "Closed (N)" toggle until it is clicked.
  const boardTrackerStates = `Array.from(document.querySelectorAll('.board-lanes .col-lane-trackers .card .card-head .badge:first-child')).map((el) => el.textContent?.trim() || '')`;
  const boardTrackersLane = (await send("Runtime.evaluate", {
    expression: `(() => {
      const fold = document.querySelector('.board-lanes .col-lane-trackers .col-fold');
      const summary = {
        order: Array.from(document.querySelectorAll('.board-lanes > .col'))
          .map((el) => Array.from(el.classList).find((name) => /^col-(open|closed|lane-)/.test(name)) || ''),
        sub: document.querySelector('.board-lanes .col-lane-trackers .col-sub')?.textContent?.trim() || '',
        fold: fold?.textContent?.trim() || '',
        foldExpanded: fold?.getAttribute('aria-expanded') || '',
        foldedStates: ${boardTrackerStates},
      };
      fold?.click();
      return summary;
    })()`,
    returnByValue: true,
  })).result.value || {};
  await sleep(100);
  // The sample tracker (ISSUE_c): one of its three children is closed, one is
  // free to start, and the untracked one waits on it.
  const boardTrackerCard = (await send("Runtime.evaluate", {
    expression: `(() => {
      const card = document.querySelector('.board-lanes .col-lane-trackers .card');
      const texts = (selector) => Array.from(card?.querySelectorAll(selector) || []).map((el) => el.textContent?.trim() || '');
      return {
        title: card?.querySelector('.card-title')?.textContent?.trim() || '',
        badges: texts('.card-program .badge'),
        ready: texts('.card-program-ready .card-program-child'),
        readyHrefs: Array.from(card?.querySelectorAll('a.card-program-child') || []).map((el) => el.getAttribute('href') || ''),
        graphHref: card?.querySelector('a.card-graph')?.getAttribute('href') || '',
        programRowsElsewhere: document.querySelectorAll('.board-lanes .col:not(.col-lane-trackers) .card-program').length,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  boardTrackersLane.unfoldedStates = (await send("Runtime.evaluate", {
    expression: `(() => {
      const states = ${boardTrackerStates};
      document.querySelector('.board-lanes .col-lane-trackers .col-fold')?.click();
      return states;
    })()`,
    returnByValue: true,
  })).result.value || [];
  await sleep(100);
  const boardPaneLayout = (await send("Runtime.evaluate", {
    expression: `(() => {
      const board = document.querySelector('.board-lanes');
      const column = Array.from(document.querySelectorAll('.board-lanes .col'))
        .find((el) => getComputedStyle(el).display !== 'none' && !el.classList.contains('col-collapsed'));
      const columns = Array.from(document.querySelectorAll('.board-lanes .col'))
        .filter((el) => getComputedStyle(el).display !== 'none');
      const regularWidths = columns
        .filter((el) => !el.classList.contains('col-collapsed'))
        .map((el) => Math.round(el.getBoundingClientRect().width));
      const rect = column?.getBoundingClientRect();
      const minRegularWidth = regularWidths.length ? Math.min(...regularWidths) : 0;
      return {
        found: !!rect,
        height: Math.round(rect?.height || 0),
        boardClientWidth: Math.round(board?.clientWidth || 0),
        boardScrollWidth: Math.round(board?.scrollWidth || 0),
        regularWidths,
        minRegularWidth,
        bottomGap: rect ? Math.round(window.innerHeight - rect.bottom) : 0,
        fillsViewport: !!rect && window.innerHeight - rect.bottom >= 8 && window.innerHeight - rect.bottom <= 32,
        readableColumns: minRegularWidth >= 380,
        scrollsHorizontally: !!board && board.scrollWidth > board.clientWidth + 2,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const boardCardChrome = (await send("Runtime.evaluate", {
    expression: `(() => {
      const card = document.querySelector('.board-lanes .card');
      const icon = card?.querySelector('.card-kind-icon');
      const badge = card?.querySelector('.badge');
      const title = card?.querySelector('.card-title');
      const iconRect = icon?.getBoundingClientRect();
      const badgeRect = badge?.getBoundingClientRect();
      const titleRect = title?.getBoundingClientRect();
      return {
        found: !!(iconRect && badgeRect && titleRect),
        iconRight: Math.round(iconRect?.right || 0),
        badgeLeft: Math.round(badgeRect?.left || 0),
        titleLeft: Math.round(titleRect?.left || 0),
        badgeStartsAfterIcon: !!(iconRect && badgeRect) && badgeRect.left >= iconRect.right + 6,
        titleStartsAfterIcon: !!(iconRect && titleRect) && titleRect.left >= iconRect.right + 6,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const boardRangeButtons = await rangeButtonLabels();
  const boardInitialStats = await statsTextOf();
  await send("Runtime.evaluate", {
    expression: "Array.from(document.querySelectorAll('.time-range-controls .toggle')).find((el) => el.textContent?.trim() === 'this week')?.click()",
  });
  await waitHtml("location.hash.includes('preset=this-week') && !document.body.innerText.includes('Loading range')");
  const boardThisWeekClick = (await send("Runtime.evaluate", {
    expression: `(() => ({
      hash: location.hash,
      active: Array.from(document.querySelectorAll('.time-range-controls .toggle-on'))
        .map((el) => el.textContent?.trim())
        .filter(Boolean),
    }))()`,
    returnByValue: true,
  })).result.value || {};
  await setControlledInput(".time-range-controls label:nth-of-type(1) input", "2026-06-10");
  const boardNarrowHtml = await waitHtml("document.querySelector('.board-lanes .card') && !document.body.innerText.includes('Loading range')");
  const boardNarrowStats = await statsTextOf();
  // A range that ends before the sample tracker was last updated: the open
  // tracker stays in the Trackers lane (the producer pins it), and nowhere else.
  await send("Runtime.evaluate", { expression: "location.hash = '#/board?from=2026-04-10&to=2026-04-30'" });
  await waitHtml("document.querySelector('.board-lanes .col-closed .card') && !document.querySelector('.board-lanes .col-open .card') && !document.body.innerText.includes('Loading range')");
  const boardPinnedTracker = (await send("Runtime.evaluate", {
    expression: `(() => {
      const titles = (selector) => Array.from(document.querySelectorAll(selector)).map((el) => el.textContent?.trim() || '');
      return {
        hash: location.hash,
        trackers: titles('.board-lanes .col-lane-trackers .card .card-title'),
        trackerBadges: titles('.board-lanes .col-lane-trackers .card .card-program .badge'),
        trackerFold: document.querySelector('.board-lanes .col-lane-trackers .col-fold')?.textContent?.trim() || '',
        statusTitles: titles('.board-lanes .col-open .card .card-title, .board-lanes .col-closed .card .card-title'),
        otherLaneTitles: titles('.board-lanes .col-lane-follow-up .card .card-title, .board-lanes .col-lane-pr .card .card-title'),
        openCount: document.querySelector('.board-lanes .col-open .col-rail-count, .board-lanes .col-open .count')?.textContent?.trim() || '',
        showing: document.querySelector('.board-controls .muted')?.textContent?.trim() || '',
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  boardPinnedTracker.stats = await statsTextOf();
  // Page 2 — the relationship graph (React Flow renders DOM card nodes; assert
  // the page, count label, and at least one node mount cleanly and the lazy
  // chunk loads without errors).
  // The canvas only renders above the mobile breakpoint (the List/Graph toggle
  // shows the list alone on narrow viewports), so pin a desktop width for this
  // desktop graph capture — otherwise the canvas is absent and the shared
  // waitHtml deadline would be burned waiting for a React Flow node.
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1100, deviceScaleFactor: 1, mobile: false });
  await sleep(100);
  await send("Runtime.evaluate", { expression: "location.hash = '#/graph'" });
  await sleep(400);
  const graphHtml = await waitHtml("document.querySelector('.react-flow__node')");
  const graphKindLabelSummary = (await send("Runtime.evaluate", {
    expression: `(() => {
      const labelsOf = (group) => Array.from(group?.querySelectorAll('.toggle') || [])
        .map((el) => el.textContent?.replace(/\\s+/g, ' ').trim())
        .filter(Boolean);
      const sideKindGroup = document.querySelector('.graph-list-kinds');
      const mentionsButton = document.querySelector('.graph-type-toggles [data-edge-type="mentions"]');
      mentionsButton?.click();
      return new Promise((resolve) => setTimeout(() => {
        const mentionGroup = Array.from(document.querySelectorAll('.graph-controls .toggle-group'))
          .find((group) => group.querySelector('.toggle-label')?.textContent?.trim() === 'mentions of');
        const mentionLabels = labelsOf(mentionGroup);
        mentionsButton?.click();
        resolve({
          sideKindLabels: labelsOf(sideKindGroup),
          mentionLabels,
        });
      }, 80));
    })()`,
    awaitPromise: true,
    returnByValue: true,
  })).result.value || {};
  let graphNodeMetricCounts = {};
  await captureTitleLinkHitTarget("graph canvas node", ".graph-page .rf-node-title[href]", ".rf-node");
  await captureOutboundLinks('Graph', ['.rf-node-repo a.card-repo']);
  const graphPaneLayout = (await send("Runtime.evaluate", {
    expression: `(() => {
      const list = document.querySelector('.graph-list');
      const canvas = document.querySelector('.graph-canvas');
      const listRect = list?.getBoundingClientRect();
      const canvasRect = canvas?.getBoundingClientRect();
      const totalWidth = listRect && canvasRect ? canvasRect.right - listRect.left : 0;
      const listShare = totalWidth > 0 ? Math.round((listRect.width / totalWidth) * 1000) / 1000 : 0;
      const bottomGap = listRect && canvasRect ? window.innerHeight - Math.max(listRect.bottom, canvasRect.bottom) : 0;
      return {
        found: !!(listRect && canvasRect),
        listWidth: Math.round(listRect?.width || 0),
        canvasWidth: Math.round(canvasRect?.width || 0),
        listHeight: Math.round(listRect?.height || 0),
        canvasHeight: Math.round(canvasRect?.height || 0),
        listShare,
        heightsMatch: !!(listRect && canvasRect) && Math.abs(listRect.height - canvasRect.height) <= 2,
        fillsViewport: !!(listRect && canvasRect) && bottomGap >= 8 && bottomGap <= 32,
        bottomGap: Math.round(bottomGap),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const boardLaneWidths = Array.isArray(boardPaneLayout.regularWidths) ? boardPaneLayout.regularWidths : [];
  graphPaneLayout.boardLaneWidths = boardLaneWidths;
  graphPaneLayout.listMatchesBoardLane =
    graphPaneLayout.listWidth > 0 && boardLaneWidths.some((width) => Math.abs(width - graphPaneLayout.listWidth) <= 2);
  const graphBoardWidthSamples = [];
  for (const width of [1280, 2200]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 1100, deviceScaleFactor: 1, mobile: false });
    await sleep(100);
    await send("Runtime.evaluate", { expression: "location.hash = '#/board'" });
    await sleep(250);
    await waitHtml("document.querySelector('.board-lanes .card')");
    const boardSample = (await send("Runtime.evaluate", {
      expression: `(() => {
        const widths = Array.from(document.querySelectorAll('.board-lanes .col'))
          .filter((el) => getComputedStyle(el).display !== 'none' && !el.classList.contains('col-collapsed'))
          .map((el) => Math.round(el.getBoundingClientRect().width));
        return { widths };
      })()`,
      returnByValue: true,
    })).result.value || {};
    await send("Runtime.evaluate", { expression: "location.hash = '#/graph'" });
    await sleep(400);
    await waitHtml("document.querySelector('.react-flow__node')");
    const graphSample = (await send("Runtime.evaluate", {
      expression: `(() => {
        const list = document.querySelector('.graph-list');
        const listRect = list?.getBoundingClientRect();
        return { listWidth: Math.round(listRect?.width || 0) };
      })()`,
      returnByValue: true,
    })).result.value || {};
    const sampleBoardLaneWidths = Array.isArray(boardSample.widths) ? boardSample.widths : [];
    graphBoardWidthSamples.push({
      width,
      boardLaneWidths: sampleBoardLaneWidths,
      graphListWidth: graphSample.listWidth || 0,
      matches: (graphSample.listWidth || 0) > 0 && sampleBoardLaneWidths.some((laneWidth) => Math.abs(laneWidth - graphSample.listWidth) <= 2),
    });
  }
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1100, deviceScaleFactor: 1, mobile: false });
  await sleep(100);
  await send("Runtime.evaluate", { expression: "location.hash = '#/graph'" });
  await sleep(300);
  await waitHtml("document.querySelector('.react-flow__node')");
  graphNodeMetricCounts = (await send("Runtime.evaluate", {
    expression: `(() => ({
      related: document.querySelectorAll('.react-flow__node .item-metric-related').length,
      threads: document.querySelectorAll('.react-flow__node .item-metric-threads').length,
    }))()`,
    returnByValue: true,
  })).result.value || {};
  // The mounted canvas pane reads the theme base, not ReactFlow's default dark
  // pane grey (#141414 → rgb(20, 20, 20)): .graph-canvas re-points RF's
  // --xy-background-color at --bg, so the resolved .react-flow background must be
  // the night-owl --bg (#011627 → rgb(1, 22, 39)). Regression guard for the
  // off-theme-grey fix; would fail on RF's default fill.
  const graphCanvasPaneBg = ((await send("Runtime.evaluate", {
    expression: "getComputedStyle(document.querySelector('.react-flow')).backgroundColor",
    returnByValue: true,
  })).result.value || "").trim();
  // Real layout measurement: no node's content may vertically overflow its
  // fixed-size box (the regression mode when a meta row gains a chip and wraps).
  const graphNodeOverflow = (await send("Runtime.evaluate", {
    expression:
      "JSON.stringify([...document.querySelectorAll('.rf-node')].filter((n) => n.scrollHeight > n.clientHeight + 1).map((n) => ({ sh: n.scrollHeight, ch: n.clientHeight, t: (n.querySelector('.rf-node-title')?.textContent || '').slice(0, 30) })))",
    returnByValue: true,
  })).result.value ?? "null";
  const graphNodeOverflows = JSON.parse(graphNodeOverflow) ?? [];
  const graphRangeButtons = await rangeButtonLabels();
  const graphInitialStats = await statsTextOf();
  await setControlledInput(".time-range-controls label:nth-of-type(1) input", "2026-06-10");
  await waitHtml("document.querySelector('.react-flow__node') && !document.body.innerText.includes('Loading range')");
  const graphNarrowStats = await statsTextOf();

  // Focus an item whose last activity predates the one-day overview. Canonical
  // history still loads it, and the useful range mismatch must remain visible
  // after the low-value `not drawn` cue is removed. PR_f qualifies: its only
  // relation is to ISSUE_e, which the tracker's `parent` edge from the freshly
  // updated ISSUE_c now draws into that overview as an endpoint.
  const offWindowFocusRef = "github:github.com|PR_f";
  await send("Runtime.evaluate", { expression: `location.hash = '#/graph?focus=${encodeURIComponent(offWindowFocusRef)}'` });
  await waitHtml("document.querySelector('.graph-list-card.active .glc-offwindow') && [...document.querySelectorAll('.glc-note')].some((note) => note.textContent?.includes('outside the current'))");
  const graphOffWindowState = (await send("Runtime.evaluate", {
    expression: `(() => ({
      activeBadge: !!document.querySelector('.graph-list-card.active .glc-offwindow'),
      explanatoryNote: [...document.querySelectorAll('.glc-note')].some((note) => note.textContent?.includes('outside the current')),
    }))()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "location.hash = '#/graph'" });
  await waitHtml("document.querySelector('.react-flow__node')");
  await setControlledInput(".time-range-controls label:nth-of-type(1) input", "2026-03-01");
  await waitHtml("document.querySelector('.react-flow__node') && !document.body.innerText.includes('Loading range')");

  // The sample contract contains two disconnected structural islands: the
  // ISSUE_c tracker's `parent` / `blocks` edges join every GitHub item into one,
  // and the GitLab pair is the other. Measure their rendered bounds in both
  // algorithms and require the packer's 72-unit gap after accounting for React
  // Flow's fitView scale.
  const expectedGraphComponents = [
    [
      "github:github.com|PR_b", "github:github.com|ISSUE_a", "github:github.com|ISSUE_UNTRACKED_99",
      "github:github.com|PR_d", "github:github.com|ISSUE_c",
      "github:github.com|PR_f", "github:github.com|ISSUE_e",
    ],
    ["gitlab:gitlab.com|gid://gitlab/MergeRequest/201", "gitlab:gitlab.com|gid://gitlab/Issue/101"],
  ];
  const measureGraphComponentPacking = async (layout) =>
    (await send("Runtime.evaluate", {
      expression: `(() => {
        const groups = ${JSON.stringify(expectedGraphComponents)};
        const allNodes = [...document.querySelectorAll('.react-flow__node')];
        const boxes = groups.map((ids) => {
          const rects = ids.map((id) => allNodes.find((node) => node.getAttribute('data-id') === id)?.getBoundingClientRect()).filter(Boolean);
          if (rects.length !== ids.length) return null;
          return {
            left: Math.min(...rects.map((rect) => rect.left)),
            top: Math.min(...rects.map((rect) => rect.top)),
            right: Math.max(...rects.map((rect) => rect.right)),
            bottom: Math.max(...rects.map((rect) => rect.bottom)),
          };
        }).filter(Boolean);
        const transform = getComputedStyle(document.querySelector('.react-flow__viewport')).transform;
        const scale = Number(/^matrix\\(([^,]+)/.exec(transform)?.[1] || 1);
        const requiredGap = 72 * scale - 3;
        let minSeparation = Number.POSITIVE_INFINITY;
        let gapOk = boxes.length === groups.length;
        for (let i = 0; i < boxes.length; i += 1) {
          for (let j = i + 1; j < boxes.length; j += 1) {
            const a = boxes[i];
            const b = boxes[j];
            const separation = Math.max(b.left - a.right, a.left - b.right, b.top - a.bottom, a.top - b.bottom);
            minSeparation = Math.min(minSeparation, separation);
            if (separation < requiredGap) gapOk = false;
          }
        }
        return { layout: ${JSON.stringify(layout)}, components: boxes.length, expected: groups.length, scale, requiredGap, minSeparation, gapOk };
      })()`,
      returnByValue: true,
    })).result.value || {};
  const graphForcePacking = await measureGraphComponentPacking("force");
  await send("Runtime.evaluate", { expression: "[...document.querySelectorAll('.graph-controls .toggle')].find((button) => button.textContent?.trim() === 'Hierarchy')?.click()" });
  await sleep(250);
  const graphHierarchyPacking = await measureGraphComponentPacking("hierarchy");
  await send("Runtime.evaluate", { expression: "[...document.querySelectorAll('.graph-controls .toggle')].find((button) => button.textContent?.trim() === 'Force')?.click()" });
  await sleep(250);
  // Graph side list: capture the (enriched) list cards, then click one to enter
  // the focus view and confirm the back button + related-items header render.
  await waitHtml("document.querySelector('.graph-list-card .card-iid')");
  await captureTitleLinkHitTarget("graph list card", ".graph-page .graph-list-card .card-title[href]", ".graph-list-card .card");
  const graphCardChrome = (await send("Runtime.evaluate", {
    expression: `(() => {
      const card = document.querySelector('.graph-page .graph-list-card:has(.card-iid) .card');
      const icon = card?.querySelector('.card-kind-icon');
      const badge = card?.querySelector('.badge');
      const title = card?.querySelector('.card-title');
      const iconRect = icon?.getBoundingClientRect();
      const badgeRect = badge?.getBoundingClientRect();
      const titleRect = title?.getBoundingClientRect();
      return {
        found: !!(iconRect && badgeRect && titleRect),
        iconRight: Math.round(iconRect?.right || 0),
        badgeLeft: Math.round(badgeRect?.left || 0),
        titleLeft: Math.round(titleRect?.left || 0),
        badgeStartsAfterIcon: !!(iconRect && badgeRect) && badgeRect.left >= iconRect.right + 6,
        titleStartsAfterIcon: !!(iconRect && titleRect) && titleRect.left >= iconRect.right + 6,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const graphListHtml = (await send("Runtime.evaluate", { expression: "document.body.innerHTML", returnByValue: true })).result.value || "";
  const graphBundleSources = await Promise.all(
    (await readdir(join(DIST, "assets")))
      .filter((name) => name.endsWith(".js"))
      .map((name) => readFile(join(DIST, "assets", name), "utf8")),
  );
  const graphNotDrawnCueAbsent = !graphListHtml.includes("not drawn") && graphBundleSources.every((source) => !source.includes("not drawn"));
  const graphFocusSearch = ((await send("Runtime.evaluate", {
    expression: "[...document.querySelectorAll('.graph-list-card .card-iid')].map((iid) => (iid.textContent || '').trim().replace(/^#/, '').trim()).find((iid) => /^\\d+$/.test(iid)) || ''",
    returnByValue: true,
  })).result.value || "").trim();
  await setControlledInput("#global-search", graphFocusSearch);
  await waitHtml(`(() => {
    const query = ${JSON.stringify(graphFocusSearch)};
    return [...document.querySelectorAll('.graph-list-card')].some((card) => (card.querySelector('.card-iid')?.textContent || '').trim().replace(/^#/, '').trim() === query);
  })()`);
  // Let GraphPage's candidate-membership effect settle after the search narrows
  // the overview before clicking the surviving card into focus.
  await sleep(150);
  let focusClickState = {};
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    focusClickState = (await send("Runtime.evaluate", {
      expression: `(() => {
        const query = ${JSON.stringify(graphFocusSearch)};
        const card = [...document.querySelectorAll('.graph-list-card')].find((candidate) => (candidate.querySelector('.card-iid')?.textContent || '').trim().replace(/^#/, '').trim() === query);
        card?.click();
        return { found: !!card, attempt: ${attempt} };
      })()`,
      returnByValue: true,
    })).result.value || {};
    await sleep(200);
    focusClickState.hash = (await send("Runtime.evaluate", { expression: "location.hash", returnByValue: true })).result.value || "";
    if (/[?&]focus=/.test(focusClickState.hash)) break;
  }
  const focusHtml = await waitHtml("document.querySelector('.graph-focus-load-ready')?.textContent.includes('1/1 hops')");
  const selectionSurfaces = [];
  async function captureSelectionSurface(pageName, selector, wrapperSelector = null) {
    // The newest Live event flashes on arrival independently of selection.
    // Compare its resting selection after that transient animation completes.
    if (pageName === "Live") await sleep(1500);
    const result = (await send("Runtime.evaluate", {
      expression: `(() => {
        const card = document.querySelector(${JSON.stringify(selector)});
        const wrapper = ${JSON.stringify(wrapperSelector)} ? document.querySelector(${JSON.stringify(wrapperSelector)}) : null;
        if (!card) return { found: false };
        const root = document.documentElement, original = root.dataset.theme;
        const themes = ['night-owl', 'paper'].map(theme => {
          root.dataset.theme = theme;
          const probe = document.createElement('span');
          probe.style.background = 'var(--selection-bg)';
          probe.style.border = '1px solid var(--selection-border)';
          document.body.append(probe);
          const expected = getComputedStyle(probe), actual = getComputedStyle(card);
          const matches = actual.backgroundColor === expected.backgroundColor && actual.borderTopColor === expected.borderTopColor;
          probe.remove();
          return { theme, matches, wrapperClear: !wrapper || getComputedStyle(wrapper).backgroundColor === 'rgba(0, 0, 0, 0)' };
        });
        root.dataset.theme = original;
        return { found: true, themes };
      })()`, returnByValue: true,
    })).result.value || {};
    selectionSurfaces.push({ pageName, ...result });
  }
  await captureSelectionSurface('Graph', '.graph-list-card.active .card');
  const focusLocator = (await send("Runtime.evaluate", {
    expression: `(() => {
      const root = document.documentElement;
      const node = document.querySelector('.rf-node-focused');
      const marker = node?.querySelector('.rf-node-focus-marker');
      const button = document.querySelector('.graph-locate-focus');
      const minimap = document.querySelector('.graph-minimap-target');
      const otherMinimapNode = document.querySelector('.react-flow__minimap-node:not(.graph-minimap-target)');
      const originalTheme = root.dataset.theme;
      const themes = ['night-owl', 'paper'].map((theme) => {
        root.dataset.theme = theme;
        const color = getComputedStyle(root).getPropertyValue('--iid').trim();
        const probe = document.createElement('span');
        probe.style.color = color;
        document.body.append(probe);
        const resolvedColor = getComputedStyle(probe).color;
        probe.remove();
        return {
          theme,
          color,
          matches: !!node && getComputedStyle(node).outlineColor === resolvedColor
            && getComputedStyle(marker).backgroundColor === resolvedColor
            && getComputedStyle(button).borderColor === resolvedColor
            && !!minimap && getComputedStyle(minimap).fill === resolvedColor
            && !!otherMinimapNode && getComputedStyle(otherMinimapNode).fill !== resolvedColor,
        };
      });
      root.dataset.theme = originalTheme;
      return {
        marker: marker?.textContent?.trim() || '',
        button: button?.getAttribute('aria-label') || '',
        outlined: !!node && getComputedStyle(node).outlineWidth === '3px',
        minimapTargets: document.querySelectorAll('.graph-minimap-target').length,
        themes,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelector('.react-flow__controls-zoomout')?.click(); document.querySelector('.react-flow__controls-zoomout')?.click(); document.querySelector('.graph-locate-focus')?.click()" });
  await sleep(550);
  const focusLocated = (await send("Runtime.evaluate", {
    expression: `(() => {
      const pane = document.querySelector('.graph-canvas')?.getBoundingClientRect();
      const node = document.querySelector('.rf-node-focused')?.getBoundingClientRect();
      const viewport = document.querySelector('.react-flow__viewport');
      if (!pane || !node || !viewport) return { found: false };
      const transform = new DOMMatrixReadOnly(getComputedStyle(viewport).transform);
      return {
        found: true,
        zoom: transform.a,
        dx: Math.round(node.left + node.width / 2 - (pane.left + pane.width / 2)),
        dy: Math.round(node.top + node.height / 2 - (pane.top + pane.height / 2)),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // The Graph minimap must scale with the viewport: on phones it may not cover a
  // large share of the pane or collide with the zoom controls / Locate button,
  // and on every width the whole graph stays inside it.
  const minimapMeasurements = [];
  for (const [width, height, mobile] of [[360, 780, true], [390, 844, true], [430, 932, true], [844, 390, true], [1280, 900, false], [1920, 1080, false], [2560, 1440, false], [3840, 2160, false]]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
    await sleep(400);
    // Phones show one pane at a time; switch to the Graph tab to measure its canvas.
    await send("Runtime.evaluate", { expression: "[...document.querySelectorAll('.graph-view-toggle [role=\"tab\"]')].find((tab) => tab.textContent.trim() === 'Graph')?.click()" });
    await sleep(500);
    minimapMeasurements.push({ width, height, ...((await send("Runtime.evaluate", {
      expression: `(() => {
        const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) }; };
        const overlap = (a, b) => !!a && !!b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        const pane = document.querySelector('.graph-canvas');
        const mm = document.querySelector('.react-flow__minimap');
        const svg = mm?.querySelector('svg')?.getBoundingClientRect();
        const rects = { pane: box(pane), minimap: box(mm), controls: box(document.querySelector('.react-flow__controls')), locate: box(document.querySelector('.graph-locate-focus')) };
        const nodes = [...document.querySelectorAll('.react-flow__minimap-node')].map((n) => n.getBoundingClientRect());
        const eps = 1;
        return {
          ...rects,
          areaRatio: rects.pane && rects.minimap ? +((rects.minimap.w * rects.minimap.h) / (rects.pane.w * rects.pane.h)).toFixed(3) : null,
          overlapsControls: overlap(rects.minimap, rects.controls),
          overlapsLocate: overlap(rects.minimap, rects.locate),
          insidePane: !!rects.pane && !!rects.minimap && rects.minimap.left >= rects.pane.left && rects.minimap.right <= rects.pane.right && rects.minimap.bottom <= rects.pane.bottom,
          nodeCount: nodes.length,
          allNodesInside: !!svg && nodes.length > 0 && nodes.every((r) => r.left >= svg.left - eps && r.right <= svg.right + eps && r.top >= svg.top - eps && r.bottom <= svg.bottom + eps),
        };
      })()`,
      returnByValue: true,
    })).result.value || {}) });
    if (process.env.SYMPHONY_BOARD_SMOKE_SHOTS) {
      const shot = await send("Page.captureScreenshot", { format: "png" });
      const { writeFileSync, mkdirSync } = await import("node:fs");
      mkdirSync(process.env.SYMPHONY_BOARD_SMOKE_SHOTS, { recursive: true });
      writeFileSync(join(process.env.SYMPHONY_BOARD_SMOKE_SHOTS, `graph-minimap-${width}x${height}.png`), Buffer.from(shot.data, "base64"));
    }
  }
  console.log("minimap measurements:", JSON.stringify(minimapMeasurements));
  // Short phone screens, Graph tab in focus mode: the chrome above the graph pane
  // must leave it most of the viewport. SYMPHONY_BOARD_SMOKE_SHOTS=<dir> also
  // writes a screenshot per size, for before/after comparisons in a PR.
  const phoneGraphMeasurements = [];
  for (const [width, height] of [[360, 640], [412, 620]]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: true });
    await sleep(400);
    await send("Runtime.evaluate", { expression: "[...document.querySelectorAll('.graph-view-toggle [role=\"tab\"]')].find((tab) => tab.textContent.trim() === 'Graph')?.click()" });
    await sleep(600);
    phoneGraphMeasurements.push({ width, height, ...((await send("Runtime.evaluate", {
      expression: `(() => {
        const pane = document.querySelector('.graph-body')?.getBoundingClientRect();
        const canvas = document.querySelector('.graph-canvas')?.getBoundingClientRect();
        return {
          paneTop: pane ? Math.round(pane.top + scrollY) : null,
          paneHeight: pane ? Math.round(pane.height) : null,
          canvasHeight: canvas ? Math.round(canvas.height) : null,
          share: pane ? +(pane.height / innerHeight).toFixed(3) : null,
          headerRows: document.querySelector('.app-header')?.getBoundingClientRect().height | 0,
          chrome: [...document.querySelectorAll('.app > *, .view-chrome > *, .view-chrome .controls > *, .graph-page > *')].filter((el) => el.getBoundingClientRect().height > 0 && el.getBoundingClientRect().top + scrollY < (pane ? pane.top + scrollY : 0)).map((el) => el.className.toString().split(' ')[0] + ':' + Math.round(el.getBoundingClientRect().top + scrollY) + '+' + Math.round(el.getBoundingClientRect().height)),
          focusCaptions: [...document.querySelectorAll('.search-suspended-note')].filter((el) => el.getBoundingClientRect().height > 0).length,
          summaryRows: [...document.querySelectorAll('.graph-focus-load, .stats-disclosure')].filter((el) => el.getBoundingClientRect().height > 0).length,
          statsHeadline: document.querySelector('.stats-disclosure .filter-summary-disclosure-summary')?.textContent || '',
          filtersSummary: document.querySelector('.filter-disclosure .filter-summary-disclosure-summary')?.textContent || '',
          inlineGraphControls: document.querySelectorAll('.graph-controls .graph-depth-controls, .graph-controls .toggle-label').length,
          syncToggle: document.querySelector('.sync-popover-toggle')?.textContent?.trim() || '',
          headerChips: [...document.querySelectorAll('.app-header .source-chip')].filter((el) => el.getBoundingClientRect().height > 0).length,
        };
      })()`,
      returnByValue: true,
    })).result.value || {}) });
    if (process.env.SYMPHONY_BOARD_SMOKE_SHOTS) {
      const shot = await send("Page.captureScreenshot", { format: "png" });
      const { writeFileSync, mkdirSync } = await import("node:fs");
      mkdirSync(process.env.SYMPHONY_BOARD_SMOKE_SHOTS, { recursive: true });
      writeFileSync(join(process.env.SYMPHONY_BOARD_SMOKE_SHOTS, `graph-phone-${width}x${height}.png`), Buffer.from(shot.data, "base64"));
    }
    // The folded controls: depth / layout live in the filters sheet, and the
    // header's sync popover holds the per-source chips.
    await send("Runtime.evaluate", { expression: "document.querySelector('.filter-disclosure')?.click()" });
    await sleep(300);
    phoneGraphMeasurements[phoneGraphMeasurements.length - 1].sheet = (await send("Runtime.evaluate", {
      expression: `(() => {
        const sheet = document.querySelector('.mobile-control-sheet');
        const depth = sheet?.querySelectorAll('.graph-depth-controls .toggle').length || 0;
        const layout = [...(sheet?.querySelectorAll('.toggle') || [])].filter((b) => /^(Force|Hierarchy)$/.test(b.textContent.trim())).length;
        sheet?.querySelector('.mobile-control-sheet-close')?.click();
        return { depth, layout };
      })()`,
      returnByValue: true,
    })).result.value || {};
    await sleep(200);
    await send("Runtime.evaluate", { expression: "document.querySelector('.sync-popover-toggle')?.click()" });
    await sleep(200);
    phoneGraphMeasurements[phoneGraphMeasurements.length - 1].popover = (await send("Runtime.evaluate", {
      expression: `(() => {
        const pop = document.querySelector('.sync-popover');
        const r = pop?.getBoundingClientRect();
        const out = { open: !!pop, chips: pop?.querySelectorAll('.source-chip').length || 0, insideViewport: !!r && r.left >= 0 && r.right <= innerWidth };
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        return out;
      })()`,
      returnByValue: true,
    })).result.value || {};
    await sleep(200);
    phoneGraphMeasurements[phoneGraphMeasurements.length - 1].popoverClosed = (await send("Runtime.evaluate", { expression: "!document.querySelector('.sync-popover')", returnByValue: true })).result.value === true;
  }
  console.log("phone graph measurements:", JSON.stringify(phoneGraphMeasurements));
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1100, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  const focusRoute = (await send("Runtime.evaluate", { expression: "location.hash", returnByValue: true })).result.value || "";
  await send("Runtime.evaluate", { expression: `(() => {
    const [path, query] = location.hash.split('?');
    const params = new URLSearchParams(query || '');
    params.set('focus', 'github:github.com|I_unknown_focus_smoke');
    params.set('depth', '2');
    location.hash = path + '?' + params.toString();
  })()` });
  await waitHtml("document.querySelector('.graph-focus-load-fallback')");
  const absentFocusLocator = (await send("Runtime.evaluate", {
    expression: `(() => ({
      focused: !!document.querySelector('.graph-list-back'),
      graphNodes: document.querySelectorAll('.react-flow__node').length,
      locator: document.querySelectorAll('.graph-locate-focus').length,
      markers: document.querySelectorAll('.rf-node-focus-marker').length,
      minimapTargets: document.querySelectorAll('.graph-minimap-target').length,
    }))()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: `location.hash = ${JSON.stringify(focusRoute)}` });
  await waitHtml("document.querySelector('.graph-focus-load-ready')?.textContent.includes('1/1 hops')");
  const focusSearchState = (await send("Runtime.evaluate", {
    expression: `(() => {
      const input = document.querySelector('#global-search');
      return {
        query: input?.value || '',
        disabled: input?.disabled === true,
        labelled: document.querySelector('.search-suspended-note')?.textContent?.includes('not applied in focus') === true,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const focusRouteQuery = new URLSearchParams(focusRoute.split("?")[1] || "").get("q");
  const focusDepthButtons = (await send("Runtime.evaluate", {
    expression: "[...document.querySelectorAll('.graph-depth-controls button')].map((button) => ({ text: button.textContent?.trim(), active: button.classList.contains('toggle-on') }))",
    returnByValue: true,
  })).result.value || [];
  const focusStats = await statsTextOf();
  const graphNeighborhoodControl = async (query = "") => {
    return (await send("Runtime.evaluate", {
      expression: `fetch('/__smoke/graph-neighborhood-control${query ? `?${query}` : ""}').then(async (response) => ({ status: response.status, body: await response.json() }))`,
      awaitPromise: true,
      returnByValue: true,
    })).result.value || {};
  };
  const clickGraphDepth = async (depth) => {
    await send("Runtime.evaluate", {
      expression: `([...document.querySelectorAll('.graph-depth-controls button')].find((button) => button.textContent?.trim() === '${depth}'))?.click()`,
    });
  };

  const graphDelayRejection = await graphNeighborhoodControl("delayMs=60001");
  await graphNeighborhoodControl();

  await clickGraphDepth(3);
  const graphDepthRefetchHtml = await waitHtml("document.querySelector('.graph-focus-load-ready')?.textContent.includes('2/3 hops') && document.body.innerText.includes('Second-hop smoke relation depth 3')");
  const graphDepthRefetchRoute = (await send("Runtime.evaluate", { expression: "location.hash", returnByValue: true })).result.value || "";

  const graphStaleDelayControl = await graphNeighborhoodControl("delayDepth=2&delayMs=700");
  await clickGraphDepth(2);
  await sleep(50);
  await clickGraphDepth(4);
  await waitHtml("document.querySelector('.graph-focus-load-ready')?.textContent.includes('2/4 hops') && document.body.innerText.includes('Second-hop smoke relation depth 4')");
  await sleep(800);
  const graphStaleRace = (await send("Runtime.evaluate", {
    expression: `(() => ({
      hash: location.hash,
      status: document.querySelector('.graph-focus-load-ready')?.textContent || '',
      hasDepth4: document.body.innerText.includes('Second-hop smoke relation depth 4'),
      hasDepth2: document.body.innerText.includes('Second-hop smoke relation depth 2'),
    }))()`,
    returnByValue: true,
  })).result.value || {};
  await graphNeighborhoodControl();

  const graphLimitResults = [];
  for (const [reason, depth] of [["depth", 3], ["nodes", 4], ["edges", 5]]) {
    await graphNeighborhoodControl(`limit=${reason}`);
    await clickGraphDepth(depth);
    const html = await waitHtml(`document.querySelector('.graph-focus-load-ready')?.textContent.includes('limited by ${reason}')`);
    graphLimitResults.push({ reason, shown: html.includes(`limited by ${reason}`), route: (await send("Runtime.evaluate", { expression: "location.hash", returnByValue: true })).result.value || "" });
  }
  await graphNeighborhoodControl();

  await graphNeighborhoodControl("fail=1");
  await clickGraphDepth(2);
  const graphNetworkFallbackHtml = await waitHtml("document.querySelector('.graph-focus-load-fallback')");
  const graphNetworkFallback = {
    labelled: graphNetworkFallbackHtml.includes("Could not load full relationship history"),
    hasFocusedList: graphNetworkFallbackHtml.includes("graph-list-back"),
    hasDirectRelation: graphNetworkFallbackHtml.includes("glc-rel-type"),
  };
  await graphNeighborhoodControl();
  await clickGraphDepth(5);
  await waitHtml("document.querySelector('.graph-focus-load-ready')?.textContent.includes('2/5 hops')");
  const focusMembershipChain = (await send("Runtime.evaluate", {
    expression: `(() => {
      const query = ${JSON.stringify(graphFocusSearch)};
      const card = [...document.querySelectorAll('.graph-list-card:not(.active)')].find((candidate) => {
        const iid = (candidate.querySelector('.card-iid')?.textContent || '').replace(/^#/, '').trim();
        return iid && iid !== query && !candidate.querySelector('.glc-offwindow');
      });
      const iid = (card?.querySelector('.card-iid')?.textContent || '').replace(/^#/, '').trim();
      card?.click();
      return { found: !!card, iid };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await waitHtml("document.querySelector('.graph-focus-load-ready')");
  const focusMembershipState = (await send("Runtime.evaluate", {
    expression: `(() => ({
      hash: location.hash,
      activeIid: (document.querySelector('.graph-list-card.active .card-iid')?.textContent || '').replace(/^#/, '').trim(),
      activeOffWindow: !!document.querySelector('.graph-list-card.active .glc-offwindow'),
      hasOffWindowNote: [...document.querySelectorAll('.glc-note')].some((note) => note.textContent?.includes('outside the current')),
    }))()`,
    returnByValue: true,
  })).result.value || {};
  await clickGraphDepth(1);
  await waitHtml("document.querySelector('.graph-focus-load-ready')?.textContent.includes('1/1 hops')");
  // Re-click the focused (active) card to toggle focus OFF — it returns to the
  // searchable list, the same exit as "← all items". Then re-enter focus so the
  // back-button assertion below still exercises that path.
  await send("Runtime.evaluate", { expression: "document.querySelector('.graph-list-card.active')?.click()" });
  await sleep(300);
  const toggleOffHtml = (await send("Runtime.evaluate", { expression: "document.body.innerHTML", returnByValue: true })).result.value || "";
  const toggleOffSearchState = (await send("Runtime.evaluate", {
    expression: `(() => {
      const input = document.querySelector('#global-search');
      const cards = [...document.querySelectorAll('.graph-list-card')];
      const query = ${JSON.stringify(graphFocusSearch)};
      return {
        hash: location.hash,
        query: input?.value || '',
        disabled: input?.disabled === true,
        cards: cards.length,
        narrowed: cards.length > 0 && cards.every((card) => (card.querySelector('.card-iid')?.textContent || '').replace(/^#/, '').trim() === query),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelector('.graph-list-card')?.click()" });
  await waitHtml("document.querySelector('.graph-focus-load-ready')");
  const rememberedDepthState = (await send("Runtime.evaluate", {
    expression: `(() => ({
      hash: location.hash,
      status: document.querySelector('.graph-focus-load-ready')?.textContent || '',
      activeDepth: [...document.querySelectorAll('.graph-depth-controls button')].find((button) => button.classList.contains('toggle-on'))?.textContent?.trim() || '',
    }))()`,
    returnByValue: true,
  })).result.value || {};
  // Click "← all items" and confirm the searchable list returns.
  await send("Runtime.evaluate", { expression: "document.querySelector('.graph-list-back')?.click()" });
  await sleep(300);
  const backHtml = (await send("Runtime.evaluate", { expression: "document.body.innerHTML", returnByValue: true })).result.value || "";
  const backSearchState = (await send("Runtime.evaluate", {
    expression: `(() => {
      const input = document.querySelector('#global-search');
      const cards = [...document.querySelectorAll('.graph-list-card')];
      const query = ${JSON.stringify(graphFocusSearch)};
      return {
        hash: location.hash,
        query: input?.value || '',
        disabled: input?.disabled === true,
        cards: cards.length,
        narrowed: cards.length > 0 && cards.every((card) => (card.querySelector('.card-iid')?.textContent || '').replace(/^#/, '').trim() === query),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // Exercise the actual copy buttons with both browser clipboard failure modes.
  async function checkCopyFailure(selector) {
    const result = await send("Runtime.evaluate", {
      expression: `(async () => {
        const button = document.querySelector(${JSON.stringify(selector)});
        if (!button) return { present: false };
        const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
        const execCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
        const rejections = [];
        const onRejected = (event) => rejections.push(String(event.reason));
        window.addEventListener('unhandledrejection', onRejected);
        const failures = [];
        try {
          for (const mode of ['legacy', 'async']) {
            Object.defineProperty(navigator, 'clipboard', { configurable: true, value:
              mode === 'legacy' ? undefined : {
                writeText: async () => { throw new Error('fixture clipboard denial'); },
              },
            });
            Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
            button.click();
            await new Promise((resolve) => setTimeout(resolve, 50));
            failures.push({ mode, copied: button.classList.contains('is-copied') });
          }
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
            writeText: async () => {},
          } });
          button.click();
          await new Promise((resolve) => setTimeout(resolve, 50));
          return { present: true, failures, rejections, success: button.classList.contains('is-copied') };
        } finally {
          window.removeEventListener('unhandledrejection', onRejected);
          if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
          else delete navigator.clipboard;
          if (execCommand) Object.defineProperty(document, 'execCommand', execCommand);
          else delete document.execCommand;
        }
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    return result.result.value || {};
  }
  // Page 3 — the Activity feed: developer-significant events from item state
  // transitions plus provider REST activity surfaces.
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1100, deviceScaleFactor: 1, mobile: false });
  await sleep(100);
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
  await sleep(300);
  const activityHtml = await waitHtml("document.querySelector('.activity-row')");
  const activityCopyFailure = await checkCopyFailure('.activity-row button[aria-label^="Copy "]');
  await captureOutboundLinks('Activity', ['.activity-meta a.card-repo']);
  await captureTitleLinkHitTarget("activity row", ".activity-page .activity-title[href]", ".activity-row");
  const activityListText = await textOf(".activity-list");
  const activityRangeButtons = await rangeButtonLabels();
  const activityCountText = await textOf(".activity-head .count");
  const activityDomRows = (await send("Runtime.evaluate", {
    expression: "document.querySelectorAll('.activity-row').length",
    returnByValue: true,
  })).result.value || 0;
  // Facet chips on the Activity feed are route-backed: clicking one must BOTH
  // write the filter into the URL and light the chip up. The reported bug was a
  // drill-down narrowing the feed while its chip stayed dark, so this is the
  // end-to-end lock for that contract. Toggle a kind chip, assert hash + chip
  // agree, then clear it so the feed returns to its unfiltered default for the
  // assertions below.
  const kindGroupExpr = `Array.from(document.querySelectorAll('.controls .toggle-group')).find((g) => g.querySelector('.toggle-label')?.textContent === 'kind')`;
  const activityFacetInitial = (await send("Runtime.evaluate", {
    expression: `(() => {
      const group = ${kindGroupExpr};
      const chip = group?.querySelector('.toggle');
      return {
        hasGroup: !!group,
        value: chip?.textContent?.trim() || null,
        kindChips: Array.from(group?.querySelectorAll('.toggle') || []).map((el) => el.textContent?.trim() || ''),
        anyOn: !!group?.querySelector('.toggle.toggle-on'),
        hashHasKind: location.hash.includes('kind='),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: `(() => { ${kindGroupExpr}?.querySelector('.toggle')?.click(); })()` });
  await sleep(250);
  const activityFacetOn = (await send("Runtime.evaluate", {
    expression: `(() => {
      const group = ${kindGroupExpr};
      const on = group?.querySelector('.toggle.toggle-on');
      return { hash: location.hash, chipOn: !!on, chipText: on?.textContent?.trim() || null, onCount: group?.querySelectorAll('.toggle.toggle-on').length || 0 };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: `(() => { ${kindGroupExpr}?.querySelector('.toggle.toggle-on')?.click(); })()` });
  await sleep(250);
  const activityFacetCleared = (await send("Runtime.evaluate", {
    expression: `(() => ({ hashHasKind: location.hash.includes('kind='), anyOn: !!${kindGroupExpr}?.querySelector('.toggle.toggle-on') }))()`,
    returnByValue: true,
  })).result.value || {};
  const activityRangeInputs = (await send("Runtime.evaluate", {
    expression: `(() => {
      const rangeInputs = Array.from(document.querySelectorAll('.time-range-controls .date-input'));
      const pickerButtons = Array.from(document.querySelectorAll('.time-range-controls .date-picker-button'));
      const wraps = Array.from(document.querySelectorAll('.time-range-controls .date-input-wrap'));
      pickerButtons[0]?.click();
      return {
        from: rangeInputs[0]?.value || '',
        to: rangeInputs[1]?.value || '',
        types: rangeInputs.map((input) => input.type),
        placeholders: rangeInputs.map((input) => input.getAttribute('placeholder') || ''),
        pickerButtons: pickerButtons.length,
        wrapWidths: wraps.map((el) => Math.round(el.getBoundingClientRect().width)),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await sleep(50);
  const activityDatePicker = (await send("Runtime.evaluate", {
    expression: `(() => ({
      open: !!document.querySelector('.date-picker-popover'),
      days: document.querySelectorAll('.date-picker-popover .date-picker-day').length,
    }))()`,
    returnByValue: true,
  })).result.value || {};
  // The rhythm heatmap tints the cells inside the feed's selected range (default
  // "this week") a distinct blue over the green density ramp. Count grid cells
  // (excluding the legend) vs the in-range subset to prove the overlay renders and
  // stays scoped to the range — not the whole grid. Guarded by `present` so this
  // no-ops if the sample contract ever ages past the trailing-12-month window.
  // Probed at 1280px: from the pane tiers (1400px) the page draws its pane
  // overview instead, and a probe there would find nothing and pass every
  // guarded check vacuously. activityPlainOverview below requires it present.
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1100, deviceScaleFactor: 1, mobile: false });
  await sleep(150);
  await waitHtml("document.querySelector('.activity-heatmap')");
  const activityHeatmap = (await send("Runtime.evaluate", {
    expression: `(() => {
      const heatmap = document.querySelector('.activity-heatmap');
      if (!heatmap) return { present: false, total: 0, inRange: 0, columns: 0, summary: false, overviewLabels: [], rangeLabels: [], scope: false, trend: false, trendBucket: null, trendScope: false, rangeSummary: false, rangeRepos: 0, rangeReposSorted: false, balancedHeight: false, listHeight: 0, panelHeight: 0 };
      const repoCounts = Array.from(heatmap.querySelectorAll('.hm-range-repos li b')).map((node) => Number((node.textContent || '').replace(/,/g, '')));
      const overviewScope = heatmap.querySelector(':scope > .hm-overview-head small')?.textContent || '';
      const overviewLabels = Array.from(heatmap.querySelectorAll(':scope > .hm-summary dt')).map((node) => node.textContent?.trim() || '');
      const rangeLabels = Array.from(heatmap.querySelectorAll('.hm-range-summary dt')).map((node) => node.textContent?.trim() || '');
      const listHeight = Math.round(document.querySelector('.activity-list')?.getBoundingClientRect().height || 0);
      const panelHeight = Math.round(heatmap.getBoundingClientRect().height || 0);
      const wideLayout = window.matchMedia('(min-width: 1451px)').matches;
      return {
        present: true,
        total: heatmap.querySelectorAll('.hm-grid .hm-cell:not(.hm-cell-empty)').length,
        inRange: heatmap.querySelectorAll('.hm-grid .hm-cell[data-in-range]').length,
        columns: heatmap.querySelectorAll('.hm-grid .hm-col').length,
        summary: !!heatmap.querySelector('.hm-summary dd'),
        overviewLabels,
        scope: overviewScope.includes('last 12 months') && overviewScope.includes(' to '),
        trend: !!heatmap.querySelector('.hm-trend-line[d]'),
        trendBucket: heatmap.querySelector('.hm-trend')?.getAttribute('data-bucket') || null,
        trendScope: (heatmap.querySelector('.hm-trend-head small')?.textContent || '').includes(' to '),
        rangeSummary: !!heatmap.querySelector('.hm-range-summary dd'),
        rangeLabels,
        rangeRepos: repoCounts.length,
        rangeReposSorted: repoCounts.length > 0 && repoCounts.every((count, index) => index === 0 || repoCounts[index - 1] >= count),
        balancedHeight: !wideLayout || listHeight + 1 >= panelHeight,
        listHeight,
        panelHeight,
      };
    })()`,
    returnByValue: true,
  })).result.value || { present: false, total: 0, inRange: 0, columns: 0, summary: false, overviewLabels: [], rangeLabels: [], scope: false, trend: false, trendBucket: null, trendScope: false, rangeSummary: false, rangeRepos: 0, rangeReposSorted: false, balancedHeight: false, listHeight: 0, panelHeight: 0 };
  // Trend hover: dispatch a mouseover on a hit band (React's onMouseEnter listens
  // to bubbled mouseover) and expect the shared per-line tooltip plus the
  // enlarged focus dot. Guarded by `present`, like the heatmap checks above.
  await send("Runtime.evaluate", {
    expression: `(() => {
      const hit = document.querySelector('.hm-trend .hm-trend-hit');
      if (!hit) return;
      const rect = hit.getBoundingClientRect();
      hit.dispatchEvent(new MouseEvent('mouseover', {
        bubbles: true,
        clientX: rect.x + rect.width / 2,
        clientY: rect.y + rect.height / 2,
      }));
    })()`,
  });
  await sleep(100);
  const trendHover = (await send("Runtime.evaluate", {
    expression: `(() => {
      const tipText = document.querySelector('.hm-tip')?.textContent || '';
      return {
        hits: document.querySelectorAll('.hm-trend .hm-trend-hit').length,
        legend: document.querySelectorAll('.hm-trend-legend .hm-trend-legend-item').length,
        lines: document.querySelectorAll('.hm-trend-chart .hm-trend-line').length,
        tip: tipText.includes('total') && /\\d/.test(tipText),
        focus: !!document.querySelector('.hm-trend-dot-focus'),
      };
    })()`,
    returnByValue: true,
  })).result.value || { hits: 0, legend: 0, lines: 0, tip: false, focus: false };
  const activityBreakpoint = {};
  for (const width of [1211, 1212, 1280, 3008]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 891, deviceScaleFactor: 1, mobile: false });
    await sleep(80);
    activityBreakpoint[String(width)] = (await send("Runtime.evaluate", {
      expression: `(() => { try {
        const layout = document.querySelector('.activity-layout');
        const list = document.querySelector('.activity-list');
        const panel = document.querySelector('.activity-heatmap');
        // The middle column: the selected event's detail sits above the
        // overview in it, so the column, not the overview, is what sits beside
        // the feed.
        const column = document.querySelector('.activity-context') || panel;
        const layoutStyle = layout ? getComputedStyle(layout) : null;
        const listRect = list?.getBoundingClientRect();
        const panelRect = column?.getBoundingClientRect();
        const trend = panel?.querySelector('.hm-trend-chart');
        const totalLine = trend?.querySelector('.hm-trend-line[data-kind="total"]');
        const trendRightGap = trend && totalLine
          ? Math.round(trend.getBoundingClientRect().right - totalLine.getBoundingClientRect().right)
          : null;
        // Unused width to the right of the row. A stacked layout whose single
        // column is still capped reads as 'fits' by every other measure while
        // stranding half the viewport, which is exactly what the foldable hit.
        // Measured against the SHELL content box, not .activity-layout's own
        // rect. The layout is a child of .activity-page, so a cap on any ancestor
        // shrinks the host too and the stranded width outside it becomes
        // invisible -- and a page-level cap is exactly what this guards against.
        const shell = document.querySelector('.app-wide');
        const shellStyle = shell ? getComputedStyle(shell) : null;
        const avail = shell
          ? shell.getBoundingClientRect().right - parseFloat(shellStyle.paddingRight || '0')
          : null;
        // Widest gap BETWEEN adjacent rendered columns. The declared grid gap
        // says nothing about a column whose content does not fill its track, and
        // that is the failure this exists to catch.
        const kids = layout ? Array.from(layout.children) : [];
        const rects = kids.map((c) => c.getBoundingClientRect());
        let innerGap = 0;
        for (let i = 1; i < rects.length; i++) {
          innerGap = Math.max(innerGap, Math.round(rects[i].left - rects[i - 1].right));
        }
        // Against the LAST rendered column, not the second: at three-column
        // widths the rail sits to the right of the panel, and comparing the
        // panel to the shell edge reported the rail width as dead space.
        const lastRect = rects.length ? rects[rects.length - 1] : null;
        const right = Math.max(listRect?.right ?? 0, panelRect?.right ?? 0, lastRect?.right ?? 0);
        return {
          columns: layoutStyle?.gridTemplateColumns || '',
          gap: layoutStyle?.columnGap || '',
          innerGap,
          trendRightGap,
          stacked: !!listRect && !!panelRect && panelRect.top > listRect.bottom - 2,
          sideBySide: !!listRect && !!panelRect && Math.abs(panelRect.top - listRect.top) <= 2 && panelRect.left > listRect.right,
          deadRight: avail != null ? Math.round(avail - right) : -1,
        };
      } catch (e) { return { probeError: String(e && e.message || e) }; } })()`,
      returnByValue: true,
    })).result.value || {};
  }
  // The rhythm calendar keeps a 620px minimum and opens pinned to the latest
  // week, so in the three-column tier (a ~613px track at 1912px) the grid
  // scrolls and used to carry the Mon/Wed/Fri labels out of view with it.
  await send("Emulation.setDeviceMetricsOverride", { width: 1912, height: 1100, deviceScaleFactor: 1, mobile: false });
  await sleep(80);
  const heatmapWeekdays = (await send("Runtime.evaluate", {
    expression: `(() => { try {
      const scroll = document.querySelector('.activity-heatmap .hm-calendar-scroll, .activity-overview .hm-calendar-scroll');
      if (!scroll) return { present: false };
      scroll.scrollLeft = scroll.scrollWidth;
      const box = scroll.getBoundingClientRect();
      const labels = Array.from(scroll.querySelectorAll('.hm-weekdays > span')).filter((n) => (n.textContent || '').trim());
      const clipped = labels.filter((n) => { const r = n.getBoundingClientRect(); return r.left < box.left - 0.5 || r.right > box.right + 0.5; }).map((n) => n.textContent.trim());
      return { present: true, overflow: Math.round(scroll.scrollWidth - scroll.clientWidth), scrollLeft: Math.round(scroll.scrollLeft), labels: labels.length, clipped };
    } catch (e) { return { probeError: String(e && e.message || e) }; } })()`,
    returnByValue: true,
  })).result.value || {};
  // Page 3b — Items: a chronological issue + change request lookup surface over items[].
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(100);
  await send("Runtime.evaluate", { expression: "location.hash = '#/items'" });
  await sleep(300);
  const itemsHtml = await waitHtml("document.querySelector('.items-page .item-row')");
  await captureOutboundLinks('Items', ['.item-row-meta a.card-repo']);
  await captureTitleLinkHitTarget("items row", ".items-page .item-row-title[href]", ".item-row");
  await captureTitleLinkHitTarget("items detail", ".items-page .items-detail-title-link", ".items-detail-title");
  const itemsRangeButtons = await rangeButtonLabels();
  const itemsCountText = await textOf(".items-head .count");
  await captureSelectionSurface('Items', '.item-row-selected');
  const itemsSummary = (await send("Runtime.evaluate", {
    expression: `new Promise((resolve) => {
      const rows = Array.from(document.querySelectorAll('.items-page .item-row'));
      const first = rows[0];
      const second = rows[1];
      const firstTitle = first?.querySelector('.item-row-title')?.textContent?.trim() || '';
      const secondTitle = second?.querySelector('.item-row-title')?.textContent?.trim() || '';
      const initialDetailTitle = document.querySelector('.items-page .items-detail-title')?.textContent?.trim() || '';
      second?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      setTimeout(() => {
        const headText = document.querySelector('.items-page .items-head')?.textContent?.replace(/\\s+/g, ' ').trim() || '';
        const splitBox = document.querySelector('.items-page .items-split')?.getBoundingClientRect();
        const splitStyle = document.querySelector('.items-page .items-split')
          ? getComputedStyle(document.querySelector('.items-page .items-split'))
          : null;
        const splitHeightVarRaw = splitStyle?.getPropertyValue('--content-pane-height')?.trim() || '';
        const splitHeightVar = Number.parseFloat(splitHeightVarRaw);
        const expectedPaneHeight = splitBox ? Math.floor(window.innerHeight - splitBox.top - 16) : 0;
        const afterClickDetailTitle = document.querySelector('.items-page .items-detail-title')?.textContent?.trim() || '';
        const listBox = document.querySelector('.items-page .items-list')?.getBoundingClientRect();
        const detailBox = document.querySelector('.items-page .items-detail')?.getBoundingClientRect();
        const detailCardBox = document.querySelector('.items-page .items-detail-card')?.getBoundingClientRect();
        const bottomGap = listBox && detailBox ? window.innerHeight - Math.max(listBox.bottom, detailBox.bottom) : 0;
        const kindGroup = Array.from(document.querySelectorAll('.controls .toggle-group'))
          .find((g) => g.querySelector('.toggle-label')?.textContent === 'kind');
        const sortButtons = Array.from(document.querySelectorAll('.items-page .items-sort .toggle'));
        const activeSortBefore = sortButtons.find((el) => el.classList.contains('toggle-on'))?.textContent?.trim() || '';
        sortButtons.find((el) => el.textContent?.trim() === 'Open')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        setTimeout(() => {
          const openSortRows = Array.from(document.querySelectorAll('.items-page .item-row'));
          const openSortStates = openSortRows.map((row) => row.querySelector('.badge')?.textContent?.trim() || '');
          const activeSortAfter = Array.from(document.querySelectorAll('.items-page .items-sort .toggle'))
            .find((el) => el.classList.contains('toggle-on'))?.textContent?.trim() || '';
          resolve({
            headText,
            rows: rows.length,
            providerLinks: Array.from(document.querySelectorAll('.items-page .item-row-title[href]')).length,
            graphLinks: Array.from(document.querySelectorAll('.items-page .item-row-graph[href^="#/graph"]')).length,
            detailMetricGraphLinks: Array.from(document.querySelectorAll('.items-page .items-detail .item-metric-related[href^="#/graph"]')).length,
            firstUpdated: first?.querySelector('time[title]')?.textContent || '',
            split: !!document.querySelector('.items-page .items-split'),
            detail: !!document.querySelector('.items-page .items-detail'),
            detailBodyText: document.querySelector('.items-page .items-detail-body')?.textContent?.trim() || '',
            selectedRows: document.querySelectorAll('.items-page .item-row-selected').length,
            firstTitle,
            secondTitle,
            initialDetailTitle,
            afterClickDetailTitle,
            listLeftOfDetail: !!listBox && !!detailBox && listBox.left < detailBox.left && listBox.right <= detailBox.left + 24,
            listHeight: Math.round(listBox?.height || 0),
            listWidth: Math.round(listBox?.width || 0),
            detailHeight: Math.round(detailBox?.height || 0),
            detailWidth: Math.round(detailBox?.width || 0),
            detailCardHeight: Math.round(detailCardBox?.height || 0),
            splitHeightVarRaw,
            splitHeightVar: Number.isFinite(splitHeightVar) ? Math.round(splitHeightVar) : 0,
            expectedPaneHeight,
            paneHeightStyleActive: Number.isFinite(splitHeightVar)
              && Math.abs(splitHeightVar - expectedPaneHeight) <= 2
              && !!listBox
              && Math.abs(listBox.height - splitHeightVar) <= 2
              && !!detailBox
              && Math.abs(detailBox.height - splitHeightVar) <= 2,
            detailFillsListHeight: !!listBox && !!detailBox && detailBox.height >= listBox.height - 2,
            detailCardFillsPane: !!detailBox && !!detailCardBox && detailCardBox.height >= detailBox.height - 2,
            bottomGap: Math.round(bottomGap),
            fillsViewport: !!listBox && !!detailBox && bottomGap >= 8 && bottomGap <= 32,
            hasKindGroup: !!kindGroup,
            kindChips: Array.from(kindGroup?.querySelectorAll('.toggle') || []).map((el) => el.textContent?.trim() || ''),
            sortButtons: sortButtons.map((el) => el.textContent?.trim() || ''),
            activeSortBefore,
            activeSortAfter,
            openSortHash: location.hash,
            openSortHasOpen: openSortStates.includes('open'),
            openSortFirstState: openSortStates[0] || '',
          });
        }, 80);
      }, 0);
    })`,
    awaitPromise: true,
    returnByValue: true,
  })).result.value || {};
  await send("Emulation.setDeviceMetricsOverride", { width: 384, height: 854, deviceScaleFactor: 3, mobile: true });
  await sleep(120);
  await send("Runtime.evaluate", { expression: "location.hash = '#/items'" });
  await sleep(300);
  await waitHtml("document.querySelectorAll('.items-page .item-row').length >= 2");
  await send("Runtime.evaluate", { expression: "(() => { const title = document.querySelectorAll('.items-page .item-row')[1]?.querySelector('.item-row-title'); title?.addEventListener('click', e => { if (title.tagName === 'A') e.preventDefault(); }, { once: true }); title?.click(); })()" });
  await sleep(180);
  const itemsMobileDetail = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.items-page .items-split');
      const rows = Array.from(document.querySelectorAll('.items-page .item-row'));
      const selected = document.querySelector('.items-page .item-row-selected');
      const detail = document.querySelector('.items-page .items-detail');
      const back = document.querySelector('.items-page .items-detail-back');
      const rowTitle = rows[1]?.querySelector('.item-row-title')?.textContent?.trim() || '';
      const detailTitle = document.querySelector('.items-page .items-detail-title')?.textContent?.replace('↗', '').trim() || '';
      const nav = document.querySelector('.items-page .items-detail .live-detail-nav');
      const navButtons = Array.from(document.querySelectorAll('.items-page .items-detail .live-detail-nav-button'));
      const count = document.querySelector('.items-page .items-detail .live-detail-nav-count')?.textContent?.replace(/\\s+/g, ' ').trim() || '';
      const selectedIndex = rows.findIndex((row) => row.classList.contains('item-row-selected'));
      const state = () => {
        const currentRows = Array.from(document.querySelectorAll('.items-page .item-row'));
        const currentSelectedIndex = currentRows.findIndex((row) => row.classList.contains('item-row-selected'));
        const currentDetail = document.querySelector('.items-page .items-detail');
        const currentCard = currentDetail?.querySelector('.items-detail-card');
        return {
          selectedIndex: currentSelectedIndex,
          detailTitle: document.querySelector('.items-page .items-detail-title')?.textContent?.replace('↗', '').trim() || '',
          rowTitle: currentRows[currentSelectedIndex]?.querySelector('.item-row-title')?.textContent?.trim() || '',
          motion: document.querySelector('.items-page .items-detail-shell')?.getAttribute('data-motion') || '',
          count: document.querySelector('.items-page .items-detail .live-detail-nav-count')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
          detailScrollTop: currentDetail?.scrollTop || 0,
          cardScrollTop: currentCard?.scrollTop || 0,
        };
      };
      const swipe = (dx) => {
        const target = document.querySelector('.items-page .items-detail');
        if (!target) return { dispatched: false, reason: 'missing-target' };
        const rect = target.getBoundingClientRect();
        const startX = Math.round(rect.left + rect.width * 0.5);
        const startY = Math.round(rect.top + rect.height * 0.65);
        const endX = startX + dx;
        const endY = startY + 4;
        try {
          const makeTouch = (x, y) => new Touch({
            identifier: 23,
            target,
            clientX: x,
            clientY: y,
            screenX: x,
            screenY: y,
            pageX: x,
            pageY: y,
            radiusX: 1,
            radiusY: 1,
          });
          const start = makeTouch(startX, startY);
          const end = makeTouch(endX, endY);
          target.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [start], targetTouches: [start], changedTouches: [start] }));
          target.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [end] }));
          return { dispatched: true, method: 'TouchEvent', dx };
        } catch (error) {
          const touch = (x, y) => ({ identifier: 23, target, clientX: x, clientY: y, screenX: x, screenY: y, pageX: x, pageY: y });
          const makeEvent = (type, touches, changedTouches) => {
            const event = new Event(type, { bubbles: true, cancelable: true });
            Object.defineProperties(event, {
              touches: { value: touches },
              targetTouches: { value: touches },
              changedTouches: { value: changedTouches },
            });
            return event;
          };
          const start = touch(startX, startY);
          const end = touch(endX, endY);
          target.dispatchEvent(makeEvent('touchstart', [start], [start]));
          target.dispatchEvent(makeEvent('touchend', [], [end]));
          return { dispatched: true, method: 'event-props', dx, reason: String(error?.message || error) };
        }
      };
      const open = {
        detailOpen: split?.getAttribute('data-detail-open') || '',
        detailDisplay: detail ? getComputedStyle(detail).display : '',
        detailPosition: detail ? getComputedStyle(detail).position : '',
        backVisible: back ? getComputedStyle(back).display !== 'none' : false,
        navVisible: nav ? getComputedStyle(nav).display !== 'none' : false,
        navButtons: navButtons.length,
        newerDisabled: navButtons[0]?.disabled === true,
        olderDisabled: navButtons[1]?.disabled === true,
        count,
        selectedIndex,
        hash: location.hash,
        rowTitle,
        detailTitle,
        selectedMatchesDetail: !!selected && rowTitle.length > 0 && selected.textContent?.includes(rowTitle) === true && detailTitle.includes(rowTitle),
      };
      const scrollCard = detail?.querySelector('.items-detail-card');
      if (scrollCard) {
        scrollCard.style.paddingBottom = '1400px';
        scrollCard.scrollTop = scrollCard.scrollHeight;
      }
      const beforeLeftScrollTop = scrollCard?.scrollTop || 0;
      const leftSwipe = swipe(-112);
      return new Promise((resolve) => setTimeout(() => {
        const afterLeft = state();
        if (scrollCard) scrollCard.scrollTop = scrollCard.scrollHeight;
        const beforeRightScrollTop = scrollCard?.scrollTop || 0;
        const rightSwipe = swipe(112);
        setTimeout(() => {
          const afterRight = state();
          history.back();
          setTimeout(() => {
        const splitAfter = document.querySelector('.items-page .items-split');
        const detailAfter = document.querySelector('.items-page .items-detail');
        resolve({
          ...open,
          beforeLeftScrollTop,
          leftSwipe,
          afterLeft,
          beforeRightScrollTop,
          rightSwipe,
          afterRight,
          afterBackDetailOpen: splitAfter?.getAttribute('data-detail-open') || '',
          afterBackDetailDisplay: detailAfter ? getComputedStyle(detailAfter).display : '',
          afterBackHash: location.hash,
        });
          }, 180);
        }, 180);
      }, 180));
    })()`,
    awaitPromise: true,
    returnByValue: true,
  })).result.value || {};
  // Page 3c — Commits: a focused, GitHub-like commit log with SCM filters. Repo
  // uses the self-styled combobox; branch uses optional commit ref details when
  // present. The smoke inflation above adds synthetic refs to exercise that path
  // without changing the tracked sample contract.
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(100);
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  await sleep(300);
  const commitsHtml = await waitHtml("document.querySelector('.commits-page .commit-row')");
  const commitsCopyFailure = await checkCopyFailure(".commits-page .commit-copy-button:not(:disabled)");
  await captureOutboundLinks('Commits', ['.commit-meta-repo a.card-repo', '.commit-ref-chip a']);
  await captureTitleLinkHitTarget("commits row", ".commits-page .commit-message-link[href]", ".commit-row-body");
  const commitsLinkDecoration = [];
  for (const width of [412, 1280]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(100);
    commitsLinkDecoration.push((await send("Runtime.evaluate", {
      expression: `(() => {
        const selectors = {
          title: '.commits-page a.commit-message-link',
          repo: '.commits-page .commit-meta-repo a',
          author: '.commits-page .commit-meta-who a',
          pullRequest: '.commits-page a.commit-cr-chip',
          branch: '.commits-page .commit-ref-chip a',
          sha: '.commits-page .commit-row-actions a:has(.commit-sha)',
        };
        return Object.fromEntries(Object.entries(selectors).map(([name, selector]) => {
          const links = Array.from(document.querySelectorAll(selector));
          return [name, {
            count: links.length,
            lines: links.map((link) => getComputedStyle(link).textDecorationLine),
          }];
        }));
      })()`,
      returnByValue: true,
    })).result.value || {});
  }
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  // The repo + branch filters collapse by default at narrow widths; expand them
  // so the toolbar layout / chrome / combobox checks below can see the controls.
  await send("Runtime.evaluate", {
    expression:
      "(() => { const d = document.querySelector('.commits-filter-disclosure'); if (d && getComputedStyle(d).display !== 'none' && d.getAttribute('aria-expanded') !== 'true') { d.click(); return 'expanded'; } return 'already-visible'; })()",
  });
  await sleep(150);
  const commitsRangeButtons = await rangeButtonLabels();
  const commitsCountText = await textOf(".commits-page .count");
  const commitsRowsAll = (await send("Runtime.evaluate", {
    expression: "document.querySelectorAll('.commits-page .commit-row').length",
    returnByValue: true,
  })).result.value || 0;
  const commitsHasCommitLink = (await send("Runtime.evaluate", {
    expression: "Array.from(document.querySelectorAll('.commits-page a.commit-message-link')).some((a) => (a.getAttribute('href') || '').includes('/commit'))",
    returnByValue: true,
  })).result.value || false;
  const commitsHasCopyHash = (await send("Runtime.evaluate", {
    expression: "document.querySelectorAll('.commits-page button[aria-label^=\"Copy commit hash\"]').length > 0",
    returnByValue: true,
  })).result.value || false;
  const commitsDateSlotsHaveLabels = (await send("Runtime.evaluate", {
    expression: `Array.from(document.querySelectorAll('.commits-page .commit-date-slot'))
      .every((el) => (el.textContent || '').includes('Commits on '))`,
    returnByValue: true,
  })).result.value || false;
  const commitsDateSlotsAreGrouped = (await send("Runtime.evaluate", {
    expression: "document.querySelectorAll('.commits-page .commit-date-slot').length < document.querySelectorAll('.commits-page .commit-row').length",
    returnByValue: true,
  })).result.value || false;
  // The separator marks a day TRANSITION, so the opening row never carries one.
  // That is the whole alignment fix: a dated row is taller, and when only the
  // first row paid that the list sat below a rail which starts at the column top.
  const commitsFirstRowDated = (await send("Runtime.evaluate", {
    expression: `(() => {
      const first = document.querySelector('.commits-page .commit-row');
      return !!first && !!first.querySelector('.commit-date-slot');
    })()`,
    returnByValue: true,
  })).result.value || false;
  // And the consequence, measured rather than inferred: the first commit card
  // and the first rail pane share a top edge.
  const commitsRailAlignment = (await send("Runtime.evaluate", {
    expression: `(() => {
      const card = document.querySelector('.commits-page .commit-row .commit-row-body');
      // The first supporting pane is the overview column's first CARD; the rail
      // is the THIRD column now, and below the three-column tier it sits under
      // the overview rather than level with the list. Compare card to card —
      // against the head TEXT this would drift by the panel's own padding.
      const pane = document.querySelector('.commits-overview > .rail-block');
      if (!card || !pane) return { found: false };
      return {
        found: true,
        offset: Math.round(card.getBoundingClientRect().top - pane.getBoundingClientRect().top),
      };
    })()`,
    returnByValue: true,
  })).result.value || { found: false };
  const commitsBodyButtons = (await send("Runtime.evaluate", {
    expression: "document.querySelectorAll('.commits-page button[aria-label^=\"Show commit body\"]').length",
    returnByValue: true,
  })).result.value || 0;
  const commitsToolbarLayout = (await send("Runtime.evaluate", {
    expression: `(() => {
      const visible = (selector, root = document) => Array.from(root.querySelectorAll(selector))
        .find((el) => getComputedStyle(el).display !== 'none' && el.getClientRects().length > 0);
      const toolbar = visible('.commits-page .commits-toolbar');
      const repoFilter = toolbar?.querySelector(':scope > .commits-filter');
      const repoInput = repoFilter?.querySelector('input.search');
      const repoField = repoFilter?.querySelector('.repo-combobox-field');
      const branch = toolbar?.querySelector(':scope > .commit-branch-select');
      const bodyButton = document.querySelector('.commits-page button[aria-label^="Show commit body"], .commits-page button[aria-label^="Hide commit body"]');
      if (!repoFilter || !repoInput || !branch) return { repoBeforeBranch: false, topAligned: false, bodyToggleHasNoTitle: false };
      const repoRect = repoInput.getBoundingClientRect();
      const filterRect = repoFilter.getBoundingClientRect();
      const branchRect = branch.getBoundingClientRect();
      const repoFieldRect = repoField ? repoField.getBoundingClientRect() : null;
      const stacked = getComputedStyle(toolbar).flexDirection === 'column';
      const stackedGap = branchRect.top - filterRect.bottom;
      return {
        repoBeforeBranch: !!(repoFilter.compareDocumentPosition(branch) & Node.DOCUMENT_POSITION_FOLLOWING),
        topAligned: stacked ? stackedGap >= 8 && stackedGap <= 14 : Math.abs(repoRect.top - branchRect.top) <= 2,
        topDelta: Math.round((stacked ? stackedGap : repoRect.top - branchRect.top) * 10) / 10,
        stacked,
        // Distance from the repo filter's right edge to the branch picker's
        // left edge, and from the branch picker to the toolbar's right edge.
        // Spread-apart reads as a large gap and a near-zero trailing space.
        branchGap: Math.round(branchRect.left - filterRect.right),
        branchTrailing: Math.round(toolbar.getBoundingClientRect().right - branchRect.right),
        // The repo combobox and branch picker should share the same pill chrome.
        chromeHeightsMatch: !!repoFieldRect && Math.abs(Math.round(repoFieldRect.height) - Math.round(branchRect.height)) <= 1,
        repoFieldHeight: repoFieldRect ? Math.round(repoFieldRect.height) : 0,
        branchHeight: Math.round(branchRect.height),
        bodyToggleHasNoTitle: !!bodyButton && !bodyButton.hasAttribute('title'),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // Line counts: present where the fixture supplies them, and — the part worth
  // guarding — ABSENT rather than zeroed where it does not, on the same action
  // line as the sha so the fixed virtualized row height still holds.
  const commitsDiffStat = (await send("Runtime.evaluate", {
    expression: `(() => {
      const rows = Array.from(document.querySelectorAll('.commits-page .commit-row-body'));
      const withStat = rows.filter((r) => r.querySelector('.commit-diffstat'));
      const first = withStat[0]?.querySelector('.commit-diffstat');
      const sha = withStat[0]?.querySelector('.commit-sha');
      return {
        rows: rows.length,
        withStat: withStat.length,
        withoutStat: rows.length - withStat.length,
        text: first ? first.textContent.trim() : null,
        // Same line as the sha chip: their vertical centers coincide.
        inlineWithSha: !!(first && sha) && Math.abs(
          (first.getBoundingClientRect().top + first.getBoundingClientRect().bottom) / 2
          - (sha.getBoundingClientRect().top + sha.getBoundingClientRect().bottom) / 2,
        ) <= 6,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const commitsAuthorControl = (await send("Runtime.evaluate", {
    expression: `(() => {
      const select = document.querySelector('.commits-page select[aria-label="Filter commits by author"]');
      if (!select) return { rendered: false };
      return {
        rendered: true,
        enabled: !select.disabled,
        options: select.options.length,
        first: select.options[0]?.textContent?.trim() ?? null,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const commitsRailOrder = (await send("Runtime.evaluate", {
    expression: `Array.from(document.querySelectorAll('.commits-page .commits-rail:not(.commit-detail) .rail-block-title')).map((el) => el.textContent.trim())`,
    returnByValue: true,
  })).result.value || [];
  const commitsBodyTogglePlacement = (await send("Runtime.evaluate", {
    expression: `(() => {
      const line = Array.from(document.querySelectorAll('.commits-page .commit-title-line'))
        .find((el) => el.querySelector('.commit-body-toggle'));
      if (!line) return { rendered: false, sameLine: false, hugsTitle: false };
      const message = line.querySelector('.commit-message-link');
      const button = line.querySelector('.commit-body-toggle');
      const main = line.closest('.commit-row-main');
      if (!message || !button || !main) return { rendered: false, sameLine: false, hugsTitle: false };
      const lineRect = line.getBoundingClientRect();
      const messageRect = message.getBoundingClientRect();
      const buttonRect = button.getBoundingClientRect();
      const mainRect = main.getBoundingClientRect();
      return {
        rendered: true,
        sameLine: Math.abs((messageRect.top + messageRect.bottom) / 2 - (buttonRect.top + buttonRect.bottom) / 2) <= 8,
        // Measure adjacency directly: a narrower list need not leave 80px
        // of unused width to keep the toggle beside its title.
        hugsTitle: buttonRect.left - messageRect.right >= -1 && buttonRect.left - messageRect.right <= 10,
        lineWidth: Math.round(lineRect.width),
        mainWidth: Math.round(mainRect.width),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const commitsRowBodyGap = (await send("Runtime.evaluate", {
    expression: `(() => {
      const rows = Array.from(document.querySelectorAll('.commits-page .commit-row-body'))
        .map((el) => {
          const rect = el.getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom };
        })
        .sort((a, b) => a.top - b.top);
      const gaps = [];
      for (let i = 1; i < rows.length; i += 1) gaps.push(Math.round(rows[i].top - rows[i - 1].bottom));
      return {
        count: gaps.length,
        minGap: gaps.length ? Math.min(...gaps) : null,
        gaps,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", {
    expression: "document.querySelector('.commits-page button[aria-label^=\"Show commit body\"]')?.click()",
  });
  await sleep(350);
  const commitsBodyExpanded = (await send("Runtime.evaluate", {
    expression: `(() => {
      const panel = document.querySelector('.commits-page .commit-body-panel');
      return !!panel && (panel.textContent || '').includes('Rendered commit body details.');
    })()`,
    returnByValue: true,
  })).result.value || false;
  const commitsExpandedBodyLayout = (await send("Runtime.evaluate", {
    expression: `(() => {
      const panel = document.querySelector('.commits-page .commit-body-panel');
      const row = panel?.closest('.commit-row');
      const body = row?.querySelector('.commit-row-body');
      const main = row?.querySelector('.commit-row-main');
      const actions = row?.querySelector('.commit-row-actions');
      const panelRect = panel?.getBoundingClientRect();
      const rowRect = row?.getBoundingClientRect();
      const bodyRect = body?.getBoundingClientRect();
      const mainRect = main?.getBoundingClientRect();
      const actionsRect = actions?.getBoundingClientRect();
      const contentBottom = Math.max(mainRect?.bottom ?? 0, actionsRect?.bottom ?? 0);
      const bodies = Array.from(document.querySelectorAll('.commits-page .commit-row-body'))
        .map((el) => {
          const rect = el.getBoundingClientRect();
          return { el, top: rect.top, bottom: rect.bottom };
        })
        .sort((a, b) => a.top - b.top);
      const index = body ? bodies.findIndex((entry) => entry.el === body) : -1;
      const afterGap = index >= 0 && bodies[index + 1] ? Math.round(bodies[index + 1].top - bodies[index].bottom) : null;
      const panelStyle = panel ? getComputedStyle(panel) : null;
      return {
        afterGap,
        bodyTrailingGap: bodyRect && panelRect ? Math.round(bodyRect.bottom - panelRect.bottom) : null,
        bodyContentTrailingGap: bodyRect && contentBottom > 0 ? Math.round(bodyRect.bottom - contentBottom) : null,
        mainTrailingGap: mainRect && panelRect ? Math.round(mainRect.bottom - panelRect.bottom) : null,
        rowTrailingGap: rowRect && bodyRect ? Math.round(rowRect.bottom - bodyRect.bottom) : null,
        overflowY: panelStyle?.overflowY || null,
        scrollHeight: panel?.scrollHeight || null,
        clientHeight: panel?.clientHeight || null,
        scrollsInternally: panel ? panel.scrollHeight > panel.clientHeight + 1 && ['auto', 'scroll'].includes(panelStyle?.overflowY || '') : null,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const commitsBranchControl = (await send("Runtime.evaluate", {
    expression: `(() => {
      const select = document.querySelector('.commit-branch-select select');
      return {
        rendered: !!select,
        enabled: !!select && !select.disabled,
        options: select ? select.options.length : 0,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const commitsNoDatalist = (await send("Runtime.evaluate", {
    expression: "document.querySelectorAll('datalist, #commit-repo-options').length === 0",
    returnByValue: true,
  })).result.value || false;
  // Open the combobox (focus + click both set it open) and inspect the styled list.
  await send("Runtime.evaluate", {
    expression: "(() => { const i = Array.from(document.querySelectorAll('.commits-filter input.search')).find((el) => getComputedStyle(el).display !== 'none' && el.getClientRects().length > 0); if (i) { i.focus(); i.click(); } })()",
  });
  await sleep(250);
  const commitsCombo = (await send("Runtime.evaluate", {
    expression: `(() => ({
      styledList: !!document.querySelector('.repo-combobox-list'),
      options: document.querySelectorAll('.repo-combobox-option').length,
    }))()`,
    returnByValue: true,
  })).result.value || {};
  // Pick the GitLab repo by mouse-down on its option (commit fires before blur).
  await send("Runtime.evaluate", {
    expression: `(() => {
      const opt = Array.from(document.querySelectorAll('.repo-combobox-option'))
        .find((el) => (el.textContent || '').includes('example-group/symphony-board-fixture'));
      opt?.querySelector('.repo-combobox-name')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    })()`,
  });
  await sleep(250);
  const commitsFiltered = (await send("Runtime.evaluate", {
    expression: `(() => ({
      hash: location.hash,
      rows: document.querySelectorAll('.commits-page .commit-row').length,
      inputValue: (Array.from(document.querySelectorAll('.commits-filter input.search')).find((el) => getComputedStyle(el).display !== 'none' && el.getClientRects().length > 0))?.value || '',
      onlyPicked: Array.from(document.querySelectorAll('.commits-page .commit-row-meta'))
        .every((el) => (el.textContent || '').includes('example-group/symphony-board-fixture')),
    }))()`,
    returnByValue: true,
  })).result.value || {};
  // Page 4 — Repo Analytics: the per-repo contract metrics table and trends.
  await send("Runtime.evaluate", { expression: "location.hash = '#/repo-analytics'" });
  await sleep(300);
  const repoHtml = await waitHtml("document.querySelector('.repo-table tbody tr')");
  await captureOutboundLinks('Metrics', ['.repo-provider-link', '.repo-actor-link']);
  await captureTitleLinkHitTarget("metrics repo", ".repo-analytics-page .repo-provider-link[href]", ".repo-name-main");
  const repoRangeButtons = await rangeButtonLabels();
  const repoCountText = await textOf(".repo-analytics-head .count");
  const repoQualityBadgeLayout = (await send("Runtime.evaluate", {
    expression: `(() => {
      const badges = Array.from(document.querySelectorAll('.repo-table td:nth-child(13) .badge'));
      const widths = badges.map((el) => Math.round(el.getBoundingClientRect().width));
      // Tolerance, not pixel-identity: the quality verdicts (active / partial /
      // idle / no data) are different proportional-font strings, so their compact
      // badges differ by a few px. The real guard is "no badge sprawls to the
      // column width", anchored by the maxWidth <= 56 check below; this only
      // rejects a gross outlier (~8px covers the verdict-text spread; sprawl 30px+).
      const min = widths.length ? Math.min(...widths) : 0;
      const max = widths.length ? Math.max(...widths) : 0;
      return {
        count: badges.length,
        maxWidth: max,
        sameWidth: max - min <= 8,
        texts: badges.map((el) => el.textContent?.trim() || ''),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const repoLinks = (await send("Runtime.evaluate", {
    expression: `(() => {
      const providerLinks = Array.from(document.querySelectorAll('.repo-provider-link'))
        .map((el) => el.getAttribute('href') || '');
      const metricLinks = Array.from(document.querySelectorAll('.repo-metric-link'))
        .map((el) => el.getAttribute('href') || '');
      return { providerLinks, metricLinks };
    })()`,
    returnByValue: true,
  })).result.value || { providerLinks: [], metricLinks: [] };
  await send("Emulation.setDeviceMetricsOverride", { width: 3440, height: 1100, deviceScaleFactor: 1, mobile: false });
  await sleep(100);
  const repoTableLayout = (await send("Runtime.evaluate", {
    expression: `(() => {
      const table = document.querySelector('.repo-table');
      const wrap = document.querySelector('.repo-table-wrap');
      const headers = Array.from(document.querySelectorAll('.repo-table thead th'));
      const widthOf = (idx) => Math.round(headers[idx]?.getBoundingClientRect().width || 0);
      const numericWidths = headers.slice(2, 12).map((el) => Math.round(el.getBoundingClientRect().width));
      const tableWidth = Math.round(table?.getBoundingClientRect().width || 0);
      const wrapWidth = Math.round(wrap?.getBoundingClientRect().width || 0);
      const repoWidth = widthOf(0);
      const actorsWidth = widthOf(13);
      return {
        tableWidth,
        wrapWidth,
        repoWidth,
        trendWidth: widthOf(1),
        actorsWidth,
        numericMin: numericWidths.length ? Math.min(...numericWidths) : 0,
        numericMax: numericWidths.length ? Math.max(...numericWidths) : 0,
        repoShare: tableWidth ? Math.round((repoWidth / tableWidth) * 1000) / 1000 : 0,
        actorsShare: tableWidth ? Math.round((actorsWidth / tableWidth) * 1000) / 1000 : 0,
        scrolls: wrap ? wrap.scrollWidth > wrap.clientWidth : false,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // Page 5 — Reviews: provider review-thread inbox as a master-detail (thread
  // list left, selected thread's full comment chain right), mirroring the Live
  // tab. Each row is one thread's live resolution state; selecting a row swaps
  // the detail pane to that thread. Keep this after Repo Analytics so the threads
  // metric is validated independently.
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(100);
  await send("Runtime.evaluate", { expression: "location.hash = '#/reviews?ireview=unresolved'" });
  await sleep(300);
  const reviewsHtml = await waitHtml("document.querySelector('.reviews-page .live-feed .live-event')");
  await captureOutboundLinks('Reviews', ['.review-row-repo a.card-repo', '.review-comment-head strong a']);
  await captureTitleLinkHitTarget("reviews detail", ".reviews-page .live-detail-title-link", ".live-detail-title");
  const reviewsRangeButtons = await rangeButtonLabels();
  const reviewsCountText = await textOf(".reviews-head .count");
  await captureSelectionSurface('Reviews', '.reviews-page .live-event-selected');
  const reviewsSummary = (await send("Runtime.evaluate", {
    expression: `(() => {
      const detail = document.querySelector('.reviews-page .live-detail');
      const card = detail?.querySelector('.live-detail-card') || null;
      const nav = detail?.querySelector('.live-detail-nav') || null;
      const feedRect = document.querySelector('.reviews-page .live-feed')?.getBoundingClientRect();
      const detailRect = detail?.getBoundingClientRect();
      const cardRect = card?.getBoundingClientRect();
      return {
        rows: document.querySelectorAll('.reviews-page .live-feed .live-event').length,
        groupedSortTitle: Array.from(document.querySelectorAll('.reviews-page .reviews-sort .toggle'))
          .find((el) => el.textContent?.trim() === 'Grouped')
          ?.getAttribute('title') || '',
        statuses: Array.from(document.querySelectorAll('.reviews-page .live-feed .live-event .badge')).map((el) => (el.textContent || '').trim()),
        previews: Array.from(document.querySelectorAll('.reviews-page .live-feed .live-event-preview')).map((el) => el.textContent || ''),
        detailLink: document.querySelector('.reviews-page .live-detail .live-detail-title-link')?.getAttribute('href') || '',
        detailComments: document.querySelectorAll('.reviews-page .live-detail .review-comment-card').length,
        // Avatars appear ONLY inside the thread (comment cards), not on rows or
        // the detail header. The first comment renders the provider photo from
        // avatar_url (4.2.0) — assert the <img> src like the Live tab does.
        rowAvatars: document.querySelectorAll('.reviews-page .live-feed .live-event .live-avatar').length,
        commentAvatarSrc: document.querySelector('.reviews-page .live-detail .review-comment-card .review-comment-avatar img')?.getAttribute('src') || '',
        commentAvatarLayout: (() => {
          const card = document.querySelector('.reviews-page .live-detail .review-comment-card');
          const avatar = card?.querySelector('.review-comment-avatar') || null;
          const main = card?.querySelector('.review-comment-main') || null;
          const avatarRect = avatar?.getBoundingClientRect();
          const mainRect = main?.getBoundingClientRect();
          return {
            avatarIsCardChild: !!(card && avatar && (avatar.closest('a') ?? avatar).parentElement === card),
            mainStartsAfterAvatar: !!(avatarRect && mainRect && mainRect.left >= avatarRect.right + 6),
          };
        })(),
        // The prev/next nav must be a SIBLING of the card (a direct child of
        // .live-detail), not nested inside it — that is what lets the shared
        // narrow-overlay flex rules pin it as the footer (mirrors the Live tab).
        navInsideCard: !!(card && nav && card.contains(nav)),
        navIsDetailChild: !!(detail && nav && nav.parentElement === detail),
        feedHeight: Math.round(feedRect?.height || 0),
        detailHeight: Math.round(detailRect?.height || 0),
        detailCardHeight: Math.round(cardRect?.height || 0),
        detailMatchesFeed: !!(feedRect && detailRect) && Math.abs(feedRect.height - detailRect.height) <= 2,
        detailCardFillsPane: !!(detailRect && cardRect) && cardRect.height >= detailRect.height - 2,
      };
    })()`,
    returnByValue: true,
  })).result.value || { rows: 0, statuses: [], previews: [], detailLink: "", detailComments: 0, navInsideCard: true, navIsDetailChild: false };
  // Selecting a different thread row swaps the detail pane to that thread's chain.
  const reviewsRowClick = (await send("Runtime.evaluate", {
    expression: `(() => {
      const rows = Array.from(document.querySelectorAll('.reviews-page .live-feed .live-event'));
      const row = rows[1] || rows[0];
      if (!row) return { rowTitle: '' };
      const rowTitle = row.querySelector('.live-event-title')?.textContent?.trim() || '';
      row.click();
      return { rowTitle };
    })()`,
    returnByValue: true,
  })).result.value || { rowTitle: "" };
  const reviewsSelect = (await waitValue(`(() => {
    const sel = document.querySelector('.reviews-page .live-feed .live-event-selected');
    const detailTitle = document.querySelector('.reviews-page .live-detail .live-detail-title')?.textContent?.trim() || '';
    if (!sel || !detailTitle) return null;
    return {
      selectedTitle: sel.querySelector('.live-event-title')?.textContent?.trim() || '',
      detailTitle,
      comments: document.querySelectorAll('.reviews-page .live-detail .review-comment-card').length,
    };
  })()`)) || { selectedTitle: "", detailTitle: "", comments: 0 };
  await send("Emulation.setDeviceMetricsOverride", { width: 384, height: 854, deviceScaleFactor: 3, mobile: true });
  await sleep(120);
  await send("Runtime.evaluate", { expression: "location.replace('#/reviews')" });
  await sleep(300);
  await waitHtml("document.querySelectorAll('.reviews-page .live-feed .live-event').length >= 2");
  await send("Runtime.evaluate", { expression: "document.querySelectorAll('.reviews-page .live-feed .live-event')[0]?.click()" });
  await sleep(180);
  const reviewsMobileScrollReset = (await send("Runtime.evaluate", {
    expression: `new Promise((resolve) => {
      const detail = document.querySelector('.reviews-page .live-detail');
      const card = detail?.querySelector('.live-detail-card');
      const beforeTitle = detail?.querySelector('.live-detail-title')?.textContent?.trim() || '';
      const beforeSelectedIndex = document.querySelector('.reviews-page .live-event-selected')?.getAttribute('data-feed-index') || '';
      if (card) {
        card.style.paddingBottom = '1400px';
        card.scrollTop = card.scrollHeight;
      }
      const beforeCardScrollTop = card?.scrollTop || 0;
      const next = detail?.querySelector('.live-detail-nav-button[aria-label="Show next thread"]');
      next?.click();
      setTimeout(() => {
        const currentDetail = document.querySelector('.reviews-page .live-detail');
        const currentCard = currentDetail?.querySelector('.live-detail-card');
        resolve({
          beforeTitle,
          beforeSelectedIndex,
          afterTitle: currentDetail?.querySelector('.live-detail-title')?.textContent?.trim() || '',
          afterSelectedIndex: document.querySelector('.reviews-page .live-event-selected')?.getAttribute('data-feed-index') || '',
          beforeCardScrollTop,
          afterCardScrollTop: currentCard?.scrollTop || 0,
          afterDetailScrollTop: currentDetail?.scrollTop || 0,
          nextDisabled: next?.disabled === true,
        });
      }, 180);
    })`,
    awaitPromise: true,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "history.back()" });
  await sleep(180);
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(120);
  // Page 6 — the Settings display filter: a per-repo checkbox list with bulk
  // controls (the sample contract spans two repos across two sources).
  await send("Runtime.evaluate", { expression: "location.hash = '#/settings'" });
  await sleep(300);
  const settingsHtml = await waitHtml("document.querySelector('.settings-page .settings-repo')");
  // Exercise the real Settings action while capturing the clipboard locally.
  // No permissions, provider calls, or environment diagnostics enter the copy.
  const expectedClientVersion = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")).version;
  const settingsVersion = (await send("Runtime.evaluate", {
    expression: `(async () => {
      const block = document.querySelector('.settings-version');
      if (!block) return { present: false };
      const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      let copied = null;
      try {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
          writeText: async (text) => { copied = text; },
        } });
        block.querySelector('button').click();
        await new Promise((resolve) => setTimeout(resolve, 50));
        const success = block.querySelector('[role="status"]').textContent;
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
          writeText: async () => { throw new Error('fixture clipboard denial'); },
        } });
        block.querySelector('button').click();
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { present: true, version: block.querySelector('[data-client-version]').textContent,
          build: block.querySelector('[data-client-build]').textContent, copied, success,
          failure: block.querySelector('[role="status"]').textContent,
          backendUnavailable: block.textContent.includes('Backend: Unavailable') };
      } finally {
        if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor);
        else delete navigator.clipboard;
      }
    })()`,
    awaitPromise: true,
    returnByValue: true,
  })).result.value || {};
  await captureOutboundLinks('Settings', ['a.settings-repo-name']);
  const settingsGroups = (await send("Runtime.evaluate", {
    expression: `(() => {
      const groups = Array.from(document.querySelectorAll('.settings-group'));
      const result = groups.map((group) => ({ title: group.querySelector('.settings-group-title')?.textContent, open: group.open }));
      for (const group of groups) {
        if (!group.open) group.querySelector('summary').click();
      }
      return { initial: result, expanded: groups.every((group) => group.open) };
    })()`,
    returnByValue: true,
  })).result.value;
  await send("Runtime.evaluate", { expression: `(() => {
    const input = document.querySelector('.server-url-input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'http://127.0.0.1:${HTTP_PORT}/');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()` });
  await sleep(100);
  await send("Runtime.evaluate", { expression: "document.querySelector('.server-form').requestSubmit()" });
  await waitValue("document.querySelector('.server-url-status')?.textContent.includes('http://127.0.0.1:') ? true : null");
  const connectionGroupAfterConnect = (await send("Runtime.evaluate", {
    expression: "document.querySelector('.settings-server').closest('details').open", returnByValue: true,
  })).result.value;
  // Connect drops the loaded data, so it must load again even for the same server.
  // The dates are in the route, see the #977 check above.
  await send("Runtime.evaluate", { expression: "location.hash = '#/settings?from=2026-06-01&to=2026-06-10'" });
  await sleep(1000);
  const rangeUrlsBeforeReconnect = rangeRequestLog.length;
  await send("Runtime.evaluate", { expression: "document.querySelector('.server-form').requestSubmit()" });
  await sleep(1000);
  const reconnectRequests = rangeRequestLog.length - rangeUrlsBeforeReconnect;
  await send("Runtime.evaluate", { expression: "location.hash = '#/settings'" });
  await send("Runtime.evaluate", { expression: "document.querySelector('.server-form .link-btn').click()" });
  await waitValue("document.querySelectorAll('.settings-live-status-list li').length > 0 ? true : null");
  const colorModeBefore = (await send("Runtime.evaluate", {
    expression: `(() => {
      const prefs = Array.from(document.querySelectorAll('.settings-page .settings-pref'));
      const colorMode = prefs.find((el) => el.querySelector('h3')?.textContent?.trim() === 'Color mode');
      const select = colorMode?.querySelector('select');
      return {
	        found: !!select,
	        before: document.documentElement.dataset.theme || '',
	        colorScheme: document.documentElement.style.colorScheme || '',
	        themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute('content') || '',
	        value: select?.value || '',
	        options: select ? Array.from(select.options).map((option) => option.value) : [],
	        labels: select ? Array.from(select.options).map((option) => option.textContent?.trim() || '') : [],
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", {
    expression: `(() => {
      const prefs = Array.from(document.querySelectorAll('.settings-page .settings-pref'));
      const colorMode = prefs.find((el) => el.querySelector('h3')?.textContent?.trim() === 'Color mode');
      const select = colorMode?.querySelector('select');
      if (!select) return false;
      select.value = 'light';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
    returnByValue: true,
  });
  await sleep(150);
  const themeAfter = (await send("Runtime.evaluate", {
    expression: `(() => ({
      root: document.documentElement.dataset.theme || '',
      stored: localStorage.getItem('symphony-board:theme') || '',
      bg: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
    }))()`,
    returnByValue: true,
  })).result.value || {};
  const settingsDisplayModel = (await send("Runtime.evaluate", {
    expression: `(() => {
      const prefs = Array.from(document.querySelectorAll('.settings-page .settings-pref'));
      const prefByTitle = (title) => prefs.find((el) => el.querySelector('h3')?.textContent?.trim() === title) || null;
      const board = prefByTitle('Board data');
      const boardBox = board?.querySelector('input[type="checkbox"]');
      const liveBox = prefByTitle('Live tab')?.querySelector('input[type="checkbox"]');
      const liveStatusRows = Array.from(document.querySelectorAll('.settings-live-status-list li')).map((el) => el.textContent?.replace(/\\s+/g, ' ').trim() || '');
      const liveRefresh = document.querySelector('.settings-live-diagnostics button');
      return {
        headings: Array.from(document.querySelectorAll('.settings-page h3')).map((el) => el.textContent?.trim() || ''),
        boardControl: boardBox?.type || '',
        boardChecked: !!boardBox?.checked,
        liveControl: liveBox?.type || '',
        boardHelp: board?.querySelector('.muted')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
        liveStatusRows,
        liveRefreshLabel: liveRefresh?.textContent?.trim() || '',
      };
    })()`,
    returnByValue: true,
  })).result.value || { headings: [], boardControl: "", liveControl: "", boardHelp: "", liveStatusRows: [], liveRefreshLabel: "" };
  const commitsFollowLatestToggle = (await send("Runtime.evaluate", {
    expression: `(() => {
      const prefs = Array.from(document.querySelectorAll('.settings-page .settings-pref'));
      const pref = prefs.find((el) => el.querySelector('h3')?.textContent?.trim() === 'Follow latest commit');
      const checkbox = pref?.querySelector('input[type="checkbox"]');
      const before = !!checkbox?.checked;
      checkbox?.click();
      return {
        found: !!checkbox,
        before,
        after: !!checkbox?.checked,
        stored: localStorage.getItem('symphony-board:commits-follow-latest'),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await sleep(150);
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  await waitHtml("document.querySelector('.commits-page .commit-detail-card')");
  const commitsFollowLatestApplied = (await send("Runtime.evaluate", {
    expression: `(() => {
      const first = document.querySelector('.commit-list .commit-row');
      const selected = document.querySelector('.commit-list .commit-row-selected');
      const selectedSha = (selected?.querySelector('.commit-sha-text, .commit-sha')?.textContent || '').trim();
      const toolbar = document.querySelector('.commit-detail-toolbar');
      const back = toolbar?.querySelector('.commit-detail-back');
      const mode = toolbar?.querySelector('.live-mode');
      return {
        hasDetail: !!document.querySelector('.commit-detail-card'),
        mode: document.querySelector('.commit-detail .live-mode')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
        toolbar: !!toolbar,
        toolbarSingleLine: !!back && !!mode && Math.abs(back.getBoundingClientRect().top - mode.getBoundingClientRect().top) <= 1,
        selectedIsFirst: !!first && first === selected,
        selectedRows: document.querySelectorAll('.commit-row-selected').length,
        selectedSha,
        stored: localStorage.getItem('symphony-board:commits-follow-latest'),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // Stay on the mounted Commits page and change its source lens. The new first
  // row belongs to a different provider, so follow mode must advance the
  // selection rather than merely having selected once during page mount.
  await send("Runtime.evaluate", {
    expression: `(() => {
      const chips = Array.from(document.querySelectorAll('.commits-source-group .toggle'));
      const target = chips.find((chip) => (chip.textContent || '').toLowerCase().includes('gitlab'));
      target?.click();
      return !!target;
    })()`,
  });
  await waitHtml("location.hash.includes('source=gitlab%3A') && document.querySelector('.commit-list .commit-row-selected')");
  const followInitialSha = JSON.stringify(commitsFollowLatestApplied.selectedSha || "");
  const commitsFollowLatestTransition = (await send("Runtime.evaluate", {
    expression: `(() => {
      const first = document.querySelector('.commit-list .commit-row');
      const selected = document.querySelector('.commit-list .commit-row-selected');
      const selectedSha = (selected?.querySelector('.commit-sha-text, .commit-sha')?.textContent || '').trim();
      const detailSha = (document.querySelector('.commit-detail-sha')?.textContent || '').trim();
      return {
        mode: document.querySelector('.commit-detail .live-mode')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
        selectedIsFirst: !!first && first === selected,
        selectedRows: document.querySelectorAll('.commit-row-selected').length,
        selectedSha,
        selectionChanged: !!selectedSha && selectedSha !== ${followInitialSha},
        detailMatches: !!selectedSha && detailSha.startsWith(selectedSha),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", {
    expression: `document.querySelectorAll('.commit-list .commit-row')[1]?.click()`,
  });
  await sleep(100);
  const commitsFollowLatestPin = (await send("Runtime.evaluate", {
    expression: `(() => {
      const rows = Array.from(document.querySelectorAll('.commit-list .commit-row'));
      const selected = document.querySelector('.commit-list .commit-row-selected');
      const release = document.querySelector('.commit-detail .live-mode-release');
      return {
        selectedIsFirst: rows[0] === selected,
        selectedRows: document.querySelectorAll('.commit-row-selected').length,
        mode: document.querySelector('.commit-detail .live-mode')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
        hasRelease: !!release,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const commitsFollowLatestReleaseClicked = (await send("Runtime.evaluate", {
    expression: `(() => {
      const release = document.querySelector('.commit-detail .live-mode-release');
      release?.click();
      return !!release;
    })()`,
    returnByValue: true,
  })).result.value || false;
  await sleep(100);
  const commitsFollowLatestRelease = (await send("Runtime.evaluate", {
    expression: `(() => {
      const first = document.querySelector('.commit-list .commit-row');
      const selected = document.querySelector('.commit-list .commit-row-selected');
      return {
        clicked: ${JSON.stringify(commitsFollowLatestReleaseClicked)},
        selectedIsFirst: !!first && first === selected,
        mode: document.querySelector('.commit-detail .live-mode')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
        stored: localStorage.getItem('symphony-board:commits-follow-latest'),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", {
    expression: `document.querySelector('.commit-list .commit-row-selected')?.click()`,
  });
  await sleep(100);
  const commitsFollowLatestClosed = (await send("Runtime.evaluate", {
    expression: `({
      hasDetail: !!document.querySelector('.commit-detail-card'),
      selectedRows: document.querySelectorAll('.commit-row-selected').length,
      stored: localStorage.getItem('symphony-board:commits-follow-latest'),
    })`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", {
    expression: `(() => {
      const chips = Array.from(document.querySelectorAll('.commits-source-group .toggle'));
      const target = chips.find((chip) => (chip.textContent || '').toLowerCase().includes('github'));
      target?.click();
      return !!target;
    })()`,
  });
  await waitHtml("location.hash.includes('source=github%3A') && document.querySelector('.commit-list .commit-row-selected') && document.querySelector('.commit-detail .live-mode-following')");
  const commitsFollowLatestReopened = (await send("Runtime.evaluate", {
    expression: `(() => {
      const first = document.querySelector('.commit-list .commit-row');
      const selected = document.querySelector('.commit-list .commit-row-selected');
      return {
        selectedIsFirst: !!first && first === selected,
        selectedRows: document.querySelectorAll('.commit-row-selected').length,
        mode: document.querySelector('.commit-detail .live-mode')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const populatedCommitsHash = (await send("Runtime.evaluate", {
    expression: "location.hash",
    returnByValue: true,
  })).result.value || "#/commits";
  await send("Runtime.evaluate", {
    expression: `document.querySelector('.commit-list .commit-row-selected')?.click()`,
  });
  await sleep(100);
  await send("Runtime.evaluate", {
    expression: "location.hash = '#/commits?source=missing%3Amissing'",
  });
  await waitHtml("document.querySelectorAll('.commit-list .commit-row').length === 0 && !document.querySelector('.commit-detail-card')");
  const commitsFollowLatestEmpty = (await send("Runtime.evaluate", {
    expression: `({
      rows: document.querySelectorAll('.commit-list .commit-row').length,
      hasDetail: !!document.querySelector('.commit-detail-card'),
      stored: localStorage.getItem('symphony-board:commits-follow-latest'),
    })`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", {
    expression: `location.hash = ${JSON.stringify(populatedCommitsHash)}`,
  });
  await waitHtml("document.querySelector('.commit-list .commit-row-selected') && document.querySelector('.commit-detail .live-mode-following')");
  const commitsFollowLatestRepopulated = (await send("Runtime.evaluate", {
    expression: `(() => {
      const first = document.querySelector('.commit-list .commit-row');
      const selected = document.querySelector('.commit-list .commit-row-selected');
      return {
        selectedIsFirst: !!first && first === selected,
        selectedRows: document.querySelectorAll('.commit-row-selected').length,
        mode: document.querySelector('.commit-detail .live-mode')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // The detail pane's vertical rhythm. Ordering the pane as title -> facts ->
  // body -> files left the body panel sharing an edge with the last meta row:
  // the `<dl>` has no bottom margin and the panel had no top margin, so a
  // filled block butted straight against the BRANCH line. Pin the separation
  // rather than the exact value, and pin it on a commit that HAS a body.
  await send("Runtime.evaluate", {
    expression: `(() => {
      const rows = Array.from(document.querySelectorAll('.commit-list .commit-row'));
      // NOT the selected row: clicking that one toggles the pane closed.
      const withBody = rows.find((row) => row.querySelector('.commit-body-toggle') && !row.classList.contains('commit-row-selected'));
      withBody?.click();
      return !!withBody;
    })()`,
  });
  await waitHtml("document.querySelector('.commit-detail-card .commit-detail-body')");
  const commitDetailRhythm = (await send("Runtime.evaluate", {
    expression: `(() => {
      const card = document.querySelector('.commit-detail-card');
      const title = card?.querySelector('.commit-detail-title');
      const meta = card?.querySelector('.commit-detail-meta');
      const body = card?.querySelector('.commit-detail-body');
      if (!card || !title || !meta || !body) return { measured: false };
      const gapAfterTitle = Math.round(meta.getBoundingClientRect().top - title.getBoundingClientRect().bottom);
      const gapBeforeBody = Math.round(body.getBoundingClientRect().top - meta.getBoundingClientRect().bottom);
      return {
        measured: true,
        gapAfterTitle,
        gapBeforeBody,
        // The facts must still read as one block, not as two halves split by a
        // gap wider than the one separating them from the body panel.
        metaTighterThanBody: gapBeforeBody >= gapAfterTitle,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // Changed files lead the digest rail while the Settings toggle is on: they
  // describe the ONE selected row, so they outrank the range-wide rankings. The
  // smoke server answers /api/commit-files with a deep fixture, so this also
  // renders the block's READY state — tree, rows and total.
  const commitFilesRailEnabled = (await send("Runtime.evaluate", {
    expression: `(() => {
      try {
        localStorage.setItem('symphony-board:commit-file-stats', 'true');
        return true;
      } catch {
        return false;
      }
    })()`,
    returnByValue: true,
  })).result.value || false;
  await send("Runtime.evaluate", { expression: "location.reload()" });
  await waitHtml("document.querySelector('.commits-page .commit-detail-card')");
  await waitHtml("document.querySelector('.commits-split > .commits-rail:not(.commit-detail) .commit-files .commit-files-list')");
  // The tree is the shape of the commit, so it renders WHOLE: a fixed-height
  // window on it would hide exactly the deep commits the shape is read for.
  const commitFilesTree = (await send("Runtime.evaluate", {
    expression: `(() => {
      const block = document.querySelector('.commits-rail:not(.commit-detail) .commit-files');
      const tree = block?.querySelector('.commit-files-tree-body');
      const summary = block?.querySelector('.commit-files-tree-summary');
      const list = block?.querySelector('.commit-files-list');
      const total = block?.querySelector('.commit-files-total');
      if (!block || !tree || !list || !total) return { rendered: false };
      const lines = (tree.textContent || '').split('\\n').length;
      const style = getComputedStyle(tree);
      return {
        rendered: true,
        lines,
        rows: list.querySelectorAll('.commit-files-row').length,
        summary: (summary?.textContent || '').trim(),
        // scrollHeight beyond the box is exactly what a capped height produces.
        clipped: tree.scrollHeight > tree.clientHeight + 1,
        maxHeight: style.maxHeight,
        overflowY: style.overflowY,
        // Tree first, then the rows, then the total.
        treeBeforeList: tree.getBoundingClientRect().bottom <= list.getBoundingClientRect().top + 1,
        totalLast: total.getBoundingClientRect().top >= list.getBoundingClientRect().bottom - 1,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const commitFilesRail = (await send("Runtime.evaluate", {
    expression: `(() => {
      const rail = document.querySelector('.commits-split > .commits-rail:not(.commit-detail)');
      const blocks = Array.from(rail?.querySelectorAll(':scope > .rail-block') || []);
      const files = rail?.querySelector('.commit-files');
      return {
        enabled: ${JSON.stringify(commitFilesRailEnabled)},
        isRailBlock: !!files && files.classList.contains('rail-block'),
        isFirstBlock: blocks.length > 0 && blocks[0] === files,
        title: files?.querySelector('.rail-block-title')?.textContent?.trim() || '',
        // Nothing of the block may leak back into the detail pane.
        inDetail: !!document.querySelector('.commit-detail .commit-files'),
        // The pane it replaced still renders its own content.
        detailStillRenders: !!document.querySelector('.commit-detail-card .commit-detail-title'),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Emulation.setDeviceMetricsOverride", { width: 384, height: 854, deviceScaleFactor: 3, mobile: true });
  await sleep(120);
  const commitsMobileBeforeTap = (await send("Runtime.evaluate", {
    expression: `(() => {
      const target = document.querySelectorAll('.commit-list .commit-row')[1];
      return {
        selected: !!document.querySelector('.commit-row-selected'),
        overlayOpen: document.querySelector('.commits-split')?.getAttribute('data-mobile-detail-open') === 'true',
        targetSha: target?.querySelector('.commit-sha')?.textContent?.trim() || '',
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelectorAll('.commit-list .commit-row')[1]?.click()" });
  await waitValue(`document.querySelector('.commit-files .commit-files-path')?.textContent?.includes('README-${commitsMobileBeforeTap.targetSha}')`);
  const commitsMobileDetail = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.commits-split');
      const detail = split?.querySelector('.commit-detail-card');
      const files = split?.querySelector('.commits-rail:not(.commit-detail) .commit-files');
      const list = split?.querySelector('.commit-list');
      const overview = split?.querySelector('.commits-overview');
      const nav = split?.querySelector('.commit-mobile-pane-nav');
      const visible = (el) => !!el && getComputedStyle(el).display !== 'none' && el.getClientRects().length > 0;
      const inViewport = (el) => !!el && el.getBoundingClientRect().top < innerHeight && el.getBoundingClientRect().bottom > 0;
      return {
        open: split?.getAttribute('data-mobile-detail-open') === 'true',
        fixed: getComputedStyle(split).position === 'fixed',
        selectedIsTappedRow: document.querySelector('.commit-row-selected') === document.querySelectorAll('.commit-list .commit-row')[1],
        selectedRows: document.querySelectorAll('.commit-row-selected').length,
        detailSha: detail?.querySelector('.commit-detail-sha')?.textContent?.trim() || '',
        detailVisible: visible(detail) && inViewport(detail),
        filesMounted: !!files,
        filesMatchTappedSha: files?.querySelector('.commit-files-path')?.textContent?.trim() === 'README-' + detail?.querySelector('.commit-detail-sha')?.textContent?.trim().slice(0, 8) + '.md',
        filesHiddenOnInfo: !!files && !visible(files),
        navVisible: visible(nav) && inViewport(nav),
        hasFilesButton: nav?.querySelector('button:last-child')?.textContent?.trim() === 'Files',
        listHidden: !visible(list),
        overviewHidden: !visible(overview),
        backLabel: nav?.querySelector('.commit-mobile-back')?.textContent?.trim().toLowerCase() || '',
        noHorizontalOverflow: split.scrollWidth <= split.clientWidth + 1,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Emulation.setDeviceMetricsOverride", { width: 1212, height: 854, deviceScaleFactor: 1, mobile: false });
  await sleep(150);
  const commitsMobileWide = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.commits-split');
      return {
        overlayClosed: split?.getAttribute('data-mobile-detail-open') !== 'true',
        dialogRemoved: split?.getAttribute('role') !== 'dialog' && split?.getAttribute('aria-modal') !== 'true',
        detailVisible: !!document.querySelector('.commit-detail-card'),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Emulation.setDeviceMetricsOverride", { width: 384, height: 854, deviceScaleFactor: 3, mobile: true });
  await sleep(150);
  const commitsMobilePortraitReturn = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.commits-split');
      const row = document.querySelector('.commit-row-selected');
      const closed = split?.getAttribute('data-mobile-detail-open') !== 'true';
      row?.click();
      return { closed, rowPresent: !!row };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await sleep(100);
  await send("Runtime.evaluate", { expression: "document.querySelector('.commit-mobile-back')?.click()" });
  await sleep(120);
  const commitsMobileAfterBack = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.commits-split');
      const list = split?.querySelector('.commit-list');
      return {
        closed: split?.getAttribute('data-mobile-detail-open') !== 'true',
        listVisible: !!list && getComputedStyle(list).display !== 'none' && list.getClientRects().length > 0,
        detailClosed: !split?.querySelector('.commit-detail-card'),
        selectedRows: split?.querySelectorAll('.commit-row-selected').length ?? -1,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // The phone page is one column that scrolls with the document: the list, the
  // overview and the rail must stay in their own bands at every scroll offset.
  // Sticky columns (meant for the side-by-side tiers) slid over each other.
  const commitsPhoneScroll = (await send("Runtime.evaluate", {
    expression: `new Promise(async (resolve) => {
      const columns = ['.commit-list', '.commits-context', '.commits-rail'];
      const band = (el) => { const r = el.getBoundingClientRect(); return { top: r.top + scrollY, bottom: r.bottom + scrollY }; };
      const nodes = columns.map((selector) => document.querySelector('.commits-split > ' + selector));
      const range = document.documentElement.scrollHeight - innerHeight;
      const offsets = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(range * f));
      let overlaps = 0;
      for (const offset of offsets) {
        scrollTo(0, offset);
        await new Promise((r) => setTimeout(r, 60));
        const bands = nodes.map((el) => el && band(el));
        if (bands.some((b) => !b)) { overlaps = -1; break; }
        for (let i = 1; i < bands.length; i++) if (bands[i].top < bands[i - 1].bottom - 1) overlaps++;
      }
      scrollTo(0, 0);
      resolve({ present: nodes.every(Boolean), scrollable: range > innerHeight / 2, overlaps, sticky: nodes.slice(1).map((el) => el && getComputedStyle(el).position) });
    })`,
    awaitPromise: true,
    returnByValue: true,
  })).result.value || {};
  // The system/browser Back must close a phone reader before leaving Commits.
  await send("Runtime.evaluate", { expression: "document.querySelector('.commit-list .commit-row')?.click()" });
  await waitValue("location.hash.includes('commitDetail=1') && document.querySelector('.commits-split')?.dataset.mobileDetailOpen === 'true' ? true : null");
  await send("Runtime.evaluate", { expression: "history.back()" });
  await waitValue("location.hash.startsWith('#/commits') && !location.hash.includes('commitDetail=1') && document.querySelector('.commits-split')?.dataset.mobileDetailOpen !== 'true' ? true : null");
  // Return to the same local closed state expected by the next scenario.
  await send("Runtime.evaluate", { expression: "document.querySelector('.commit-row-selected')?.click()" });
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1100, deviceScaleFactor: 1, mobile: false });
  await sleep(120);
  await send("Runtime.evaluate", {
    expression: `(() => {
      try {
        localStorage.setItem('symphony-board:commit-file-stats', 'false');
      } catch {
        /* the assertion above already recorded whether storage works */
      }
    })()`,
  });
  const commitsCompactSplits = [];
  for (const width of [761, 933, 1211]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 704, deviceScaleFactor: 1, mobile: false });
    await sleep(120);
    const before = (await send("Runtime.evaluate", {
      expression: `(() => {
        const row = document.querySelectorAll('.commit-list .commit-row')[1];
        const targetSha = row?.querySelector('.commit-sha')?.textContent?.trim() || '';
        const disclosure = document.querySelector('.commits-filter-disclosure');
        const panel = document.querySelector('#inline-commits-filter-panel');
        const filtersCollapsed = panel?.hidden === true && !!disclosure?.getClientRects().length;
        row?.click();
        disclosure?.click();
        return { targetSha, filtersCollapsed };
      })()`, returnByValue: true,
    })).result.value || {};
    await sleep(120);
    const opened = (await send("Runtime.evaluate", {
      expression: `(() => {
        const panel = document.querySelector('#inline-commits-filter-panel');
        const expanded = panel?.hidden === false && !!panel?.querySelector('[aria-label="Filter commits by author"]')?.getClientRects().length;
        document.querySelector('.commits-filter-disclosure')?.click();
        return expanded;
      })()`, returnByValue: true,
    })).result.value;
    await sleep(120);
    const reader = (await send("Runtime.evaluate", {
      expression: `(() => {
        const split = document.querySelector('.commits-split');
        const list = split?.querySelector('.commit-list');
        const support = split?.querySelector('.commits-compact-support');
        const detail = support?.querySelector('.commit-detail-card');
        const l = list?.getBoundingClientRect(), d = detail?.getBoundingClientRect();
        const fits = !!l && !!d && l.right <= d.left && d.top >= 0 && d.top < innerHeight && d.right <= innerWidth;
        const independentScroll = getComputedStyle(list).overflowY === 'auto' && getComputedStyle(support).overflowY === 'auto' && support.clientHeight <= list.clientHeight + 2;
        const sha = detail?.querySelector('.commit-detail-meta')?.textContent || '';
        const filesMounted = !!support?.querySelector('.commit-files');
        const noHorizontalOverflow = document.documentElement.scrollWidth <= innerWidth;
        detail?.querySelector('.commit-detail-back')?.click();
        return { fits, independentScroll, sha, filesMounted, noHorizontalOverflow, overlayClosed: split?.getAttribute('role') !== 'dialog' };
      })()`, returnByValue: true,
    })).result.value || {};
    await sleep(100);
    const closed = (await send("Runtime.evaluate", {
      expression: "!document.querySelector('.commit-detail-card') && document.querySelector('#inline-commits-filter-panel')?.hidden === true", returnByValue: true,
    })).result.value;
    commitsCompactSplits.push({ width, ...before, opened, ...reader, closed });
  }
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1100, deviceScaleFactor: 1, mobile: false });
  await sleep(120);
  const commitFilesRequestsAtDisable = commitFilesRequestCount;
  await send("Runtime.evaluate", { expression: "location.reload()" });
  await waitHtml("document.querySelector('.commits-page .commit-list .commit-row-selected')");
  const commitFilesRequestsBeforePhoneTap = commitFilesRequestCount;
  const commitFilesRailOff = (await send("Runtime.evaluate", {
    expression: `({
      hasBlock: !!document.querySelector('.commit-files'),
      firstTitle: document.querySelector('.commits-split > .commits-rail:not(.commit-detail) .rail-block-title')?.textContent?.trim() || '',
    })`,
    returnByValue: true,
  })).result.value || {};
  await send("Emulation.setDeviceMetricsOverride", { width: 933, height: 704, deviceScaleFactor: 1, mobile: false });
  await waitHtml("document.querySelector('.commits-compact-support .commit-files .commit-files-list')");
  const commitFilesCompactFollowing = (await send("Runtime.evaluate", {
    expression: `(() => {
      const detail = document.querySelector('.commits-compact-support .commit-detail-card');
      return { following: !!detail?.querySelector('.live-mode-following'),
        sha: detail?.querySelector('.commit-detail-sha')?.textContent?.trim() || '',
        file: document.querySelector('.commits-compact-support .commit-files-path')?.textContent?.trim() || '' };
    })()`, returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelectorAll('.commit-list .commit-row')[1]?.click()" });
  await sleep(120);
  await send("Runtime.evaluate", { expression: "document.querySelector('.commit-detail .live-mode-release')?.click()" });
  await sleep(150);
  const commitFilesCompactReleased = (await send("Runtime.evaluate", {
    expression: `(() => {
      const detail = document.querySelector('.commits-compact-support .commit-detail-card');
      return { following: !!detail?.querySelector('.live-mode-following'),
        sha: detail?.querySelector('.commit-detail-sha')?.textContent?.trim() || '',
        file: document.querySelector('.commits-compact-support .commit-files-path')?.textContent?.trim() || '' };
    })()`, returnByValue: true,
  })).result.value || {};
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1100, deviceScaleFactor: 1, mobile: false });
  await sleep(120);
  const swipeCommitDetail = async (selector, dx, dy = 4) => {
    await send("Runtime.evaluate", { expression: `(() => {
      const target = document.querySelector(${JSON.stringify(selector)});
      if (!target) throw new Error('Missing commit swipe target');
      const rect = target.getBoundingClientRect();
      const x = rect.left + rect.width * .7, y = rect.top + Math.min(100, rect.height / 2);
      const make = (x, y) => new Touch({ identifier: 28, target,
        clientX: x, clientY: y, screenX: x, screenY: y, pageX: x, pageY: y });
      const start = make(x, y), end = make(x + ${dx}, y + ${dy});
      target.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true,
        touches: [start], targetTouches: [start], changedTouches: [start] }));
      target.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true,
        touches: [], targetTouches: [], changedTouches: [end] }));
    })()` });
    await sleep(180);
  };
  const commitSwipeState = async () => (await send("Runtime.evaluate", {
    expression: `({ sha: document.querySelector('.commit-detail-sha')?.textContent,
      file: document.querySelector('.commit-files-path')?.textContent?.trim(),
      pane: document.querySelector('.commits-split')?.dataset.mobilePane,
      following: !!document.querySelector('.commit-detail .live-mode-following'),
      scroll: document.querySelector('.commits-split > .commits-rail')?.scrollTop || 0 })`,
    returnByValue: true,
  })).result.value;
  const overviewSwipeFirst = await commitSwipeState();
  await swipeCommitDetail('.commits-overview', -130);
  if ((await commitSwipeState()).sha !== overviewSwipeFirst.sha) throw new Error('Desktop overview swipe navigated commit detail');
  await send("Emulation.setDeviceMetricsOverride", { width: 933, height: 704, deviceScaleFactor: 1, mobile: false });
  await sleep(150);
  const compactSwipeFirst = await commitSwipeState();
  await swipeCommitDetail('.commit-detail-card', 130);
  if ((await commitSwipeState()).sha !== compactSwipeFirst.sha) throw new Error('Commit swipe crossed newest boundary');
  await swipeCommitDetail('.commit-detail-card', -130, 180);
  await swipeCommitDetail('.commit-detail-title-link', -130);
  await swipeCommitDetail('.commit-list .commit-row-body', -130);
  if ((await commitSwipeState()).sha !== compactSwipeFirst.sha) throw new Error('Commit swipe intercepted vertical gesture, link, or list');
  await swipeCommitDetail('.commit-detail-card', -130);
  const compactSwipeOlder = await commitSwipeState();
  if (!compactSwipeOlder.sha || compactSwipeOlder.sha === compactSwipeFirst.sha || compactSwipeOlder.following ||
      compactSwipeOlder.file !== `README-${compactSwipeOlder.sha.slice(0, 8)}.md`) throw new Error('Compact commit swipe did not synchronize older detail/files');
  await swipeCommitDetail('.commit-detail-card', 130);
  if ((await commitSwipeState()).sha !== compactSwipeFirst.sha) throw new Error('Compact commit swipe did not return to newer commit');
  await send("Runtime.evaluate", { expression: "document.querySelector('.commit-detail .live-mode-release')?.click()" });
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1100, deviceScaleFactor: 1, mobile: false });
  await sleep(120);
  const commitFilesRequestsBeforeFinalPhoneTap = commitFilesRequestCount;
  await send("Emulation.setDeviceMetricsOverride", { width: 384, height: 854, deviceScaleFactor: 3, mobile: true });
  await sleep(150);
  await send("Runtime.evaluate", { expression: "document.querySelectorAll('.commit-list .commit-row')[2]?.click()" });
  await waitHtml("document.querySelector('.commits-split[data-mobile-detail-open=\"true\"] .commit-files .commit-files-list')");
  const commitFilesMobileDefault = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.commits-split');
      const detail = split?.querySelector('.commit-detail-card');
      const rail = split?.querySelector(':scope > .commits-rail');
      const files = rail?.querySelector('.commit-files');
      const nav = split?.querySelector('.commit-mobile-pane-nav');
      return {
        detailVisible: !!detail && detail.getBoundingClientRect().top < innerHeight,
        filesMounted: !!files,
        infoPaneActive: split?.getAttribute('data-mobile-pane') === 'info',
        filesPaneHidden: !!rail && getComputedStyle(rail).display === 'none',
        fileRows: files?.querySelectorAll('.commit-files-row').length ?? 0,
        onlyFilePane: rail?.querySelectorAll(':scope > .rail-block').length === 1,
        detailSha: detail?.querySelector('.commit-detail-sha')?.textContent?.trim() || '',
        firstFile: files?.querySelector('.commit-files-path')?.textContent?.trim() || '',
        navVisible: !!nav && nav.getBoundingClientRect().top < innerHeight && nav.getBoundingClientRect().bottom > 0,
        navSpansPane: !!nav && !!split && Math.abs(nav.getBoundingClientRect().right - split.getBoundingClientRect().right + parseFloat(getComputedStyle(split).paddingRight)) < 2,
        filesButtonRightAligned: !!nav && Math.abs(nav.querySelector('button:last-child').getBoundingClientRect().right - nav.getBoundingClientRect().right) < 2,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const commitFilesRequestsAfterPhoneTap = commitFilesRequestCount;
  const commitFilesPhoneRequestedSha = commitFilesLastRequestedSha;
  const commitReaderFooter = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.commits-split');
      const footer = split?.querySelector(':scope > .commit-detail-nav');
      const info = split?.querySelector(':scope > .commits-context');
      const rect = footer?.getBoundingClientRect();
      return { outsideContent: !!footer, bottom: rect?.bottom,
        fullWidth: !!rect && !!info && Math.abs(rect.right - info.getBoundingClientRect().right) < 2,
        contentBottom: info?.getBoundingClientRect().bottom, height: innerHeight };
    })()`, returnByValue: true,
  })).result.value || {};
  if (!commitReaderFooter.outsideContent || !commitReaderFooter.fullWidth || commitReaderFooter.bottom < commitReaderFooter.height - 30 ||
      commitReaderFooter.contentBottom > commitReaderFooter.bottom - 30) {
    throw new Error('Commit reader navigation must stay at viewport bottom outside scrolling Info/Files content: ' + JSON.stringify(commitReaderFooter));
  }
  const commitReaderFilled = (await send("Runtime.evaluate", {
    expression: `(() => {
      const pane = document.querySelector('.commits-split > .commits-context');
      const card = pane?.querySelector('.commit-detail-card');
      return !!pane && !!card && card.getBoundingClientRect().bottom >= pane.getBoundingClientRect().bottom - 2 &&
        Math.abs(card.getBoundingClientRect().right - pane.getBoundingClientRect().right) < 2 &&
        Math.abs(card.getBoundingClientRect().left - pane.getBoundingClientRect().left) < 2;
    })()`, returnByValue: true,
  })).result.value;
  if (!commitReaderFilled) throw new Error('Commit card must fill the phone reader like Live');
  for (const width of [624, 704, 384]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 854, deviceScaleFactor: 3, mobile: true });
    await sleep(150);
    const fillsWidth = (await send("Runtime.evaluate", {
      expression: `(() => {
        const pane = document.querySelector('.commits-split > .commits-context')?.getBoundingClientRect();
        const card = document.querySelector('.commit-detail-card')?.getBoundingClientRect();
        return !!pane && !!card && Math.abs(pane.left - card.left) < 2 && Math.abs(pane.right - card.right) < 2;
      })()`, returnByValue: true,
    })).result.value;
    if (!fillsWidth) throw new Error('Commit card must fill phone width at ' + width);
  }
  const phoneBlankFirst = await commitSwipeState();
  await swipeCommitDetail('.commits-split > .commits-context', -130);
  if ((await commitSwipeState()).sha === phoneBlankFirst.sha) throw new Error('Commit Info blank scrolling area does not accept swipe');
  await swipeCommitDetail('.commits-split', 130);
  if ((await commitSwipeState()).sha !== phoneBlankFirst.sha) throw new Error('Commit reader outer blank area does not accept swipe');
  await send("Runtime.evaluate", { expression: "document.querySelector('.commit-mobile-pane-nav button:last-child')?.click()" });
  await sleep(550);
  const commitFilesMobileJump = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.commits-split');
      const rail = split?.querySelector(':scope > .commits-rail');
      const info = split?.querySelector(':scope > .commits-context');
      const nav = split?.querySelector('.commit-mobile-pane-nav');
      const files = document.querySelector('.commit-files');
      const heading = files?.querySelector('.rail-block-title');
      const row = files?.querySelector('.commit-files-row');
      const inViewport = (el) => !!el && el.getBoundingClientRect().top < innerHeight && el.getBoundingClientRect().bottom > 0;
      return {
        headingVisible: inViewport(heading),
        firstRowVisible: inViewport(row),
        filesPaneActive: split?.getAttribute('data-mobile-pane') === 'files',
        infoPaneHidden: !!info && getComputedStyle(info).display === 'none',
        filesPaneSpansPane: !!rail && !!split && !!files && Math.abs(rail.getBoundingClientRect().right - split.getBoundingClientRect().right + parseFloat(getComputedStyle(split).paddingRight)) < 2 && Math.abs(files.getBoundingClientRect().right - rail.getBoundingClientRect().right) < 2 && Math.abs(files.getBoundingClientRect().left - rail.getBoundingClientRect().left) < 2,
        navClearOfContent: !!nav && !!rail && nav.getBoundingClientRect().bottom <= rail.getBoundingClientRect().top + 2,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Emulation.setDeviceMetricsOverride", { width: 384, height: 500, deviceScaleFactor: 3, mobile: true });
  await sleep(100);
  const phoneSwipeFirst = await commitSwipeState();
  await send("Runtime.evaluate", { expression: "document.querySelector('.commits-split > .commits-rail').scrollTop = 100" });
  await swipeCommitDetail('.commits-split > .commits-rail', -130);
  await waitHtml("(() => { const sha = document.querySelector('.commit-detail-sha')?.textContent; return sha && document.querySelector('.commit-files-path')?.textContent?.trim() === 'README-' + sha.slice(0, 8) + '.md'; })()");
  const phoneSwipeOlder = await commitSwipeState();
  if (phoneSwipeOlder.sha === phoneSwipeFirst.sha || phoneSwipeOlder.pane !== 'files' ||
      phoneSwipeOlder.scroll !== 0 || phoneSwipeOlder.file !== `README-${phoneSwipeOlder.sha.slice(0, 8)}.md`) throw new Error('Phone swipe did not preserve Files pane, synchronize files, or reset scrolling: ' + JSON.stringify({ before: phoneSwipeFirst, after: phoneSwipeOlder }));
  await swipeCommitDetail('.commit-files', 130);
  if ((await commitSwipeState()).sha !== phoneSwipeFirst.sha) throw new Error('Phone files swipe did not return to newer commit');
  const footerBeforeScroll = (await send("Runtime.evaluate", {
    expression: "document.querySelector('.commits-split > .commit-detail-nav')?.getBoundingClientRect().top", returnByValue: true,
  })).result.value;
  const commitFilesMobileScroll = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.commits-split');
      const rail = split?.querySelector(':scope > .commits-rail');
      const nav = split?.querySelector('.commit-mobile-pane-nav');
      const navTop = nav?.getBoundingClientRect().top;
      if (rail) rail.scrollTop = rail.scrollHeight;
      return {
        railScrollTop: rail?.scrollTop,
        railScrollHeight: rail?.scrollHeight,
        railClientHeight: rail?.clientHeight,
        splitScrollTop: split?.scrollTop,
        navStable: navTop != null && Math.abs(nav.getBoundingClientRect().top - navTop) < 2,
        footerStable: Math.abs(document.querySelector('.commits-split > .commit-detail-nav')?.getBoundingClientRect().top - ${footerBeforeScroll}) < 2,
        navClearOfContent: !!nav && !!rail && nav.getBoundingClientRect().bottom <= rail.getBoundingClientRect().top + 2,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelector('.commit-mobile-pane-nav button:nth-child(2)')?.click()" });
  await sleep(550);
  const commitInfoMobileScroll = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.commits-split');
      const info = split?.querySelector(':scope > .commits-context');
      const nav = split?.querySelector('.commit-mobile-pane-nav');
      const navTop = nav?.getBoundingClientRect().top;
      const detail = info?.querySelector('.commit-detail-card');
      const originalMinHeight = detail?.style.minHeight || '';
      if (detail && info) detail.style.minHeight = String(info.clientHeight + 120) + 'px';
      if (info) info.scrollTop = info.scrollHeight;
      const result = {
        infoScrollTop: info?.scrollTop,
        infoScrollHeight: info?.scrollHeight,
        infoClientHeight: info?.clientHeight,
        splitScrollTop: split?.scrollTop,
        navStable: navTop != null && Math.abs(nav.getBoundingClientRect().top - navTop) < 2,
        navClearOfContent: !!nav && !!info && nav.getBoundingClientRect().bottom <= info.getBoundingClientRect().top + 2,
      };
      if (detail) detail.style.minHeight = originalMinHeight;
      if (info) info.scrollTop = 0;
      return result;
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Emulation.setDeviceMetricsOverride", { width: 384, height: 854, deviceScaleFactor: 3, mobile: true });
  const commitFilesMobileReturn = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.commits-split');
      const detail = split?.querySelector('.commit-detail-card');
      const rail = split?.querySelector(':scope > .commits-rail');
      const info = split?.querySelector(':scope > .commits-context');
      return {
        atTop: info?.scrollTop < 3,
        detailVisible: !!detail && detail.getBoundingClientRect().top < innerHeight,
        infoPaneActive: split?.getAttribute('data-mobile-pane') === 'info',
        filesPaneHidden: !!rail && getComputedStyle(rail).display === 'none',
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelector('.commit-mobile-back')?.click()" });
  await sleep(100);
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1100, deviceScaleFactor: 1, mobile: false });
  // Restore the default/manual mode so the existing row-selection interactions
  // later in this smoke remain independent from the new follow behavior.
  await send("Runtime.evaluate", { expression: "location.hash = '#/settings'" });
  await waitHtml("document.querySelector('.settings-page')");
  const commitsFollowLatestRestored = (await send("Runtime.evaluate", {
    expression: `(() => {
      const prefs = Array.from(document.querySelectorAll('.settings-page .settings-pref'));
      const pref = prefs.find((el) => el.querySelector('h3')?.textContent?.trim() === 'Follow latest commit');
      const checkbox = pref?.querySelector('input[type="checkbox"]');
      if (checkbox?.checked) checkbox.click();
      return {
        checked: !!checkbox?.checked,
        stored: localStorage.getItem('symphony-board:commits-follow-latest'),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await sleep(150);
  const liveCapabilitiesBeforeRefresh = await capabilitiesRequests();
  const liveStatusRefresh = (await send("Runtime.evaluate", {
    expression: `(() => {
      const button = document.querySelector('.settings-live-diagnostics button');
      if (!button || button.disabled) return { clicked: false, label: button?.textContent?.trim() || '' };
      const label = button.textContent?.trim() || '';
      button.click();
      return { clicked: true, label };
    })()`,
    returnByValue: true,
  })).result.value || { clicked: false, label: "" };
  const liveCapabilitiesAfterRefresh = liveStatusRefresh.clicked
    ? await waitForCapabilitiesRequests(liveCapabilitiesBeforeRefresh)
    : liveCapabilitiesBeforeRefresh;
  const tabOrderBefore = (await send("Runtime.evaluate", {
    expression: `(() => Array.from(document.querySelectorAll('.page-tabs .tab')).map((el) => el.textContent?.replace(/\\s+/g, ' ').trim() || ''))()`,
    returnByValue: true,
  })).result.value || [];
  const tabOrderClick = (await send("Runtime.evaluate", {
    expression: `(() => {
      const prefs = Array.from(document.querySelectorAll('.settings-page .settings-pref'));
      const tabOrder = prefs.find((el) => el.querySelector('h3')?.textContent?.trim() === 'Tab order');
      const button = tabOrder?.querySelector('button[aria-label="Move Graph earlier"]');
      if (!button || button.disabled) return { clicked: false };
      button.click();
      return { clicked: true };
    })()`,
    returnByValue: true,
  })).result.value || { clicked: false };
  await sleep(150);
  const tabOrderAfterMove = (await send("Runtime.evaluate", {
    expression: `(() => {
      const labels = Array.from(document.querySelectorAll('.page-tabs .tab')).map((el) => el.textContent?.replace(/\\s+/g, ' ').trim() || '');
      const rows = Array.from(document.querySelectorAll('.settings-tab-order-list li')).map((el) => el.querySelector('span')?.textContent?.trim() || '');
      return {
        labels,
        rows,
        stored: localStorage.getItem('symphony-board:content-tab-order') || '',
      };
    })()`,
    returnByValue: true,
  })).result.value || { labels: [], rows: [], stored: "" };
  const liveOnlySettings = (await send("Runtime.evaluate", {
    expression: `(() => {
      const prefs = Array.from(document.querySelectorAll('.settings-page .settings-pref'));
      const prefByTitle = (title) => prefs.find((el) => el.querySelector('h3')?.textContent?.trim() === title) || null;
      const board = prefByTitle('Board data');
      const boardBox = board?.querySelector('input[type="checkbox"]');
      const liveBox = prefByTitle('Live tab')?.querySelector('input[type="checkbox"]');
      if (boardBox?.checked) boardBox.click();
      return {
        boardChecked: !!boardBox?.checked,
        liveChecked: !!liveBox?.checked,
        hasPreview: !!prefByTitle('Live feed preview'),
        hasTypes: !!prefByTitle('Live event types'),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await sleep(200);
  await send("Runtime.evaluate", {
    expression: `(() => {
      const prefs = Array.from(document.querySelectorAll('.settings-page .settings-pref'));
      const board = prefs.find((el) => el.querySelector('h3')?.textContent?.trim() === 'Board data');
      const boardBox = board?.querySelector('input[type="checkbox"]');
      if (boardBox && !boardBox.checked) boardBox.click();
    })()`,
  });
  await sleep(200);
  const boardDataOnlyReenabledTabs = (await send("Runtime.evaluate", {
    expression: `(() => {
      const prefs = Array.from(document.querySelectorAll('.settings-page .settings-pref'));
      const prefByTitle = (title) => prefs.find((el) => el.querySelector('h3')?.textContent?.trim() === title) || null;
      const liveChecked = !!prefByTitle('Live tab')?.querySelector('input[type="checkbox"]')?.checked;
      const nav = document.querySelector('.page-tabs');
      const tabs = Array.from(document.querySelectorAll('.page-tabs .tab')).map((el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return {
          label: el.textContent?.replace(/\\s+/g, ' ').trim() || '',
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          display: style.display,
          visibility: style.visibility,
          opacity: style.opacity,
        };
      });
      return {
        boardData: nav?.getAttribute('data-board-data') || '',
        liveChecked,
        labels: tabs.map((tab) => tab.label),
        visibleLabels: tabs.filter((tab) => tab.width > 0 && tab.height > 0 && tab.display !== 'none' && tab.visibility !== 'hidden' && tab.opacity !== '0').map((tab) => tab.label),
      };
    })()`,
    returnByValue: true,
  })).result.value || { boardData: "", liveChecked: false, labels: [], visibleLabels: [] };
  await send("Runtime.evaluate", {
    expression: `(() => {
      const prefs = Array.from(document.querySelectorAll('.settings-page .settings-pref'));
      const board = prefs.find((el) => el.querySelector('h3')?.textContent?.trim() === 'Board data');
      const boardBox = board?.querySelector('input[type="checkbox"]');
      if (boardBox && boardBox.checked) boardBox.click();
    })()`,
  });
  await sleep(200);
  await send("Runtime.evaluate", {
    expression: `(() => {
      const prefs = Array.from(document.querySelectorAll('.settings-page .settings-pref'));
      const live = prefs.find((el) => el.querySelector('h3')?.textContent?.trim() === 'Live tab');
      const box = live?.querySelector('input[type="checkbox"]');
      if (box && box.checked) box.click();
      location.hash = '#/activity';
    })()`,
  });
  await sleep(250);
  const bothOffGuardHtml = await waitHtml("document.querySelector('.state-msg')");
  const bothOffGuard = (await send("Runtime.evaluate", {
    expression: `(() => {
      const msg = document.querySelector('.state-msg');
      const header = document.querySelector('.app-header');
      const title = header?.querySelector('h1')?.textContent?.trim() || '';
      const icon = header?.querySelector('.brand-refresh-app-icon');
      const sourceChips = header?.querySelectorAll('.source-chip').length || 0;
      const syncButton = !!header?.querySelector('.sync-button');
      const enable = Array.from(msg?.querySelectorAll('button, a') || [])
        .find((el) => /Enable Live/i.test(el.textContent || ''));
      return {
        text: msg?.textContent?.replace(/\\s+/g, ' ').trim() || '',
        title,
        hasBrandIcon: !!icon,
        sourceChips,
        syncButton,
        hasEnableLive: !!enable,
        enableTag: enable?.tagName?.toLowerCase() || '',
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", {
    expression: `(() => {
      location.hash = '#/settings';
    })()`,
  });
  await sleep(250);
  await waitHtml("document.querySelector('.settings-page')");
  await send("Runtime.evaluate", {
    expression: `(() => {
      const prefs = Array.from(document.querySelectorAll('.settings-page .settings-pref'));
      const prefByTitle = (title) => prefs.find((el) => el.querySelector('h3')?.textContent?.trim() === title) || null;
      const boardBox = prefByTitle('Board data')?.querySelector('input[type="checkbox"]');
      if (boardBox && !boardBox.checked) boardBox.click();
      const liveBox = prefByTitle('Live tab')?.querySelector('input[type="checkbox"]');
      if (liveBox && !liveBox.checked) liveBox.click();
    })()`,
  });
  await sleep(200);
  // Deep link — a board card's "focus in graph" link (#/graph?focus=<ref>) opens
  // the graph ALREADY in that item's focus view (not the plain list); the canvas
  // shows the focus subgraph, so the global search bar stays EMPTY (it is a
  // cross-tab filter, not a navigation channel). Back on the board, confirm the
  // affordance renders, click it, then confirm the focus view (back button) +
  // canvas mounted, the search box untouched, and the default range kept.
  await send("Runtime.evaluate", { expression: "location.hash = '#/board'" });
  await sleep(300);
  const board2Html = await waitHtml("document.querySelector('.board-lanes .card')");
  await captureTitleLinkHitTarget("board card", ".board-lanes .card-title[href]", ".card");
  // (The tracker's card opens its program view instead, which has its own checks.)
  await send("Runtime.evaluate", { expression: "[...document.querySelectorAll('.board-lanes .card-graph')].find((link) => !(link.getAttribute('href') || '').includes('ISSUE_c'))?.click()" });
  await sleep(500);
  const deepLinkHtml = await waitHtml("document.querySelector('.graph-list-back')");
  const deepLinkSearch = (await send("Runtime.evaluate", { expression: "document.querySelector('.search')?.value || ''", returnByValue: true })).result.value || "";
  // A canvas node's title is a real anchor to the provider issue/PR page (not
  // just the whole-node click handler): new tab + noopener, and `nodrag` so
  // grabbing the title never starts a React Flow node drag.
  const nodeTitleLink = (await send("Runtime.evaluate", {
    expression: `(() => {
      const t = document.querySelector('.react-flow__node .rf-node-title');
      if (!t) return { found: false };
      return {
        found: true,
        isAnchor: t.tagName === 'A',
        href: t.getAttribute('href') || '',
        newTab: t.getAttribute('target') === '_blank' && (t.getAttribute('rel') || '').includes('noopener'),
        noDrag: t.classList.contains('nodrag'),
      };
    })()`,
    returnByValue: true,
  })).result.value || { found: false };
  const deepLinkGeometry = (await send("Runtime.evaluate", {
    expression: `(() => {
      const rects = (selector) => Array.from(document.querySelectorAll(selector)).map((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      });
      const nodes = rects('.react-flow__node');
      const labels = rects('.rf-edge-label');
      const gap = (a, b) => {
        const dx = Math.max(0, Math.max(a.left - b.right, b.left - a.right));
        const dy = Math.max(0, Math.max(a.top - b.bottom, b.top - a.bottom));
        return Math.hypot(dx, dy);
      };
      const intersects = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      let minNodeGap = Infinity;
      for (let i = 0; i < nodes.length; i += 1) {
        for (let j = i + 1; j < nodes.length; j += 1) minNodeGap = Math.min(minNodeGap, gap(nodes[i], nodes[j]));
      }
      return {
        nodeCount: nodes.length,
        labelCount: labels.length,
        minNodeGap: Number.isFinite(minNodeGap) ? Math.round(minNodeGap) : null,
        labelsClearNodes: labels.every((label) => nodes.every((node) => !intersects(label, node))),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const deepLinkRange = (await send("Runtime.evaluate", {
    expression: `(() => {
      const rangeInputs = Array.from(document.querySelectorAll('.time-range-controls .date-input'));
      const pickerButtons = Array.from(document.querySelectorAll('.time-range-controls .date-picker-button'));
      const active = Array.from(document.querySelectorAll('.time-range-controls .toggle-on'))
        .map((el) => el.textContent?.trim())
        .filter(Boolean);
      return {
        from: rangeInputs[0]?.value || '',
        to: rangeInputs[1]?.value || '',
        types: rangeInputs.map((input) => input.type),
        placeholders: rangeInputs.map((input) => input.getAttribute('placeholder') || ''),
        pickerButtons: pickerButtons.length,
        active,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // URL-backed focus: the deep-link arrival carries "?focus="; "← all items"
  // clears it from the hash; clicking a canvas NODE focuses that node and
  // writes "?focus=" back (the title anchor owns the external link, so the
  // node-body click is free to mean focus); history.back() steps back to the
  // unfocused state. Each step asserts the hash AND the visible view together.
  const urlFocus = { arrival: "", afterBack: "", afterBackFlatList: false, afterNode: "", afterNodeFocusView: false, afterHistory: "", afterHistoryFlatList: false };
  urlFocus.arrival = (await send("Runtime.evaluate", { expression: "location.hash", returnByValue: true })).result.value || "";
  await send("Runtime.evaluate", { expression: "document.querySelector('.graph-list-back')?.click()" });
  await sleep(400);
  urlFocus.afterBack = (await send("Runtime.evaluate", { expression: "location.hash", returnByValue: true })).result.value || "";
  urlFocus.afterBackFlatList = !!(await send("Runtime.evaluate", { expression: "document.querySelector('.graph-list-search') ? 1 : 0", returnByValue: true })).result.value;
  await send("Runtime.evaluate", { expression: "document.querySelector('.react-flow__node')?.click()" });
  await sleep(400);
  urlFocus.afterNode = (await send("Runtime.evaluate", { expression: "location.hash", returnByValue: true })).result.value || "";
  urlFocus.afterNodeFocusView = !!(await send("Runtime.evaluate", { expression: "document.querySelector('.graph-list-back') ? 1 : 0", returnByValue: true })).result.value;
  await send("Runtime.evaluate", { expression: "history.back()" });
  await sleep(400);
  urlFocus.afterHistory = (await send("Runtime.evaluate", { expression: "location.hash", returnByValue: true })).result.value || "";
  urlFocus.afterHistoryFlatList = !!(await send("Runtime.evaluate", { expression: "document.querySelector('.graph-list-search') ? 1 : 0", returnByValue: true })).result.value;
  // Manual sync control: the Header exposes the writer-owned Sync action when the
  // daemon control surface is available (mocked above). Confirm it renders
  // enabled, enters the running (disabled) state on click, then completes and
  // shows the reloaded status. The "disabled" state is the run-active button;
  // the "unavailable" state (no control surface) is covered by the unit tests.
  await waitValue("document.querySelector('.header-aside .sync-button') ? 1 : null");
  const syncInitial = (await send("Runtime.evaluate", {
    expression: `(() => {
      const btn = document.querySelector('.header-aside .sync-button');
      return { rendered: !!btn, enabled: !!btn && !btn.disabled, label: btn?.textContent?.trim() || '' };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelector('.header-aside .sync-button')?.click()" });
  await sleep(150);
  const syncRunning = (await send("Runtime.evaluate", {
    expression: `(() => {
      const btn = document.querySelector('.header-aside .sync-button');
      const status = document.querySelector('.header-aside .sync-status');
      return { disabled: !!btn && btn.disabled, label: btn?.textContent?.trim() || '', status: status?.textContent?.trim() || '' };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await waitValue(`(() => {
    const status = document.querySelector('.header-aside .sync-status');
    return status && /Synced|reloaded/.test(status.textContent || '') ? 1 : null;
  })()`);
  const syncDone = (await send("Runtime.evaluate", {
    expression: `(() => {
      const btn = document.querySelector('.header-aside .sync-button');
      const status = document.querySelector('.header-aside .sync-status');
      return { enabled: !!btn && !btn.disabled, label: btn?.textContent?.trim() || '', status: status?.textContent?.trim() || '' };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // Settings advanced sync controls: mode, source scope, dry-run, run button.
  await send("Runtime.evaluate", { expression: "location.hash = '#/settings'" });
  await sleep(300);
  const settingsSyncHtml = await waitHtml("document.querySelector('.settings-sync')");
  // A full run releases its slot without updating last. The fast poll must
  // discover the pause well before the 15s idle probe.
  await send("Runtime.evaluate", { expression: `(() => {
    const mode = document.querySelector('.sync-mode');
    mode.value = 'full';
    mode.dispatchEvent(new Event('change', { bubbles: true }));
  })()` });
  await send("Runtime.evaluate", { expression: "document.querySelector('.sync-run-button').click()" });
  const pauseShown = await waitValue("document.querySelector('.settings-sync .sync-pause')?.textContent.includes('03:04:05 UTC')", 6000);
  await send("Runtime.evaluate", { expression: "document.querySelector('.header-aside .sync-button').click()" });
  const pauseRunning = await waitValue("document.querySelector('.header-aside .sync-status')?.textContent.includes('Syncing incremental') && !!document.querySelector('.header-aside .sync-pause')");
  const pauseIdle = await waitValue("!document.querySelector('.header-aside .sync-button').disabled && !!document.querySelector('.settings-sync .sync-pause')");
  syncMock.pause = undefined;
  await send("Runtime.evaluate", { expression: "window.dispatchEvent(new Event('focus'))" });
  const pauseCleared = await waitValue("!document.querySelector('.sync-pause')");
  // With the config capability mocked, Settings renders the sub-tab bar; the
  // Sources editor lives behind the URL-backed "sources" tab.
  const settingsTabsHtml = await waitHtml("document.querySelector('.settings-tabs')");
  await send("Runtime.evaluate", { expression: "location.hash = '#/settings?tab=sources'" });
  await sleep(300);
  const settingsConfigHtml = await waitHtml("document.querySelector('.settings-config')");
  const sourcesTabDisplayGone = (await send("Runtime.evaluate", {
    expression: "document.querySelector('.settings-repo') === null && document.querySelector('.settings-sync') === null",
    returnByValue: true,
  })).result.value === true;

  // The board/graph/repo-analytics item-facet lens is route-backed and shared:
  // clicking a board kind chip must write `ikind=` into the URL, light the chip,
  // and PERSIST when hopping to the Graph tab (the sticky lens travels across a
  // tab hop via nav.tabHref). This locks the cross-tab single-track behaviour.
  await send("Runtime.evaluate", { expression: "location.hash = '#/board'" });
  await sleep(350);
  await waitHtml("document.querySelector('.board-lanes .card') && document.querySelector('.controls .toggle-group')");
  const itemKindGroupExpr = `Array.from(document.querySelectorAll('.controls .toggle-group')).find((g) => g.querySelector('.toggle-label')?.textContent === 'kind')`;
  const boardFacetInitial = (await send("Runtime.evaluate", {
    expression: `(() => { const g = ${itemKindGroupExpr}; const c = g?.querySelector('.toggle'); return { hasGroup: !!g, value: c?.textContent?.trim() || null, anyOn: !!g?.querySelector('.toggle.toggle-on'), hashHasIkind: location.hash.includes('ikind=') }; })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: `(() => { ${itemKindGroupExpr}?.querySelector('.toggle')?.click(); })()` });
  await sleep(300);
  const boardFacetOn = (await send("Runtime.evaluate", {
    expression: `(() => { const g = ${itemKindGroupExpr}; const on = g?.querySelector('.toggle.toggle-on'); return { hash: location.hash, chipOn: !!on, chipText: on?.textContent?.trim() || null, onCount: g?.querySelectorAll('.toggle.toggle-on').length || 0 }; })()`,
    returnByValue: true,
  })).result.value || {};
  // Hop to the Graph tab via the real tab anchor (routeHref -> nav.tabHref).
  await send("Runtime.evaluate", { expression: `(() => { Array.from(document.querySelectorAll('.page-tabs a')).find((a) => (a.textContent || '').trim() === 'Graph')?.click(); })()` });
  await sleep(400);
  await waitHtml("location.hash.startsWith('#/graph') && document.querySelector('.controls .toggle-group')");
  const graphFacetCarry = (await send("Runtime.evaluate", {
    expression: `(() => { const g = ${itemKindGroupExpr}; const on = g?.querySelector('.toggle.toggle-on'); return { hash: location.hash, chipOn: !!on, chipText: on?.textContent?.trim() || null }; })()`,
    returnByValue: true,
  })).result.value || {};
  // The review-thread lens is a route-backed item facet too: clicking the
  // "unresolved" chip must write ?ireview=unresolved AND light the chip. This
  // guards the chip<->route<->filter wiring (a missing useMemo dep on the route
  // field silently breaks the toggle — chip never lights, data never filters).
  await send("Runtime.evaluate", { expression: "location.hash = '#/board'" });
  await sleep(350);
  await waitHtml("document.querySelector('.board-lanes .card') && document.querySelector('.controls .toggle-group')");
  const reviewGroupExpr = `Array.from(document.querySelectorAll('.controls .toggle-group')).find((g) => g.querySelector('.toggle-label')?.textContent === 'review')`;
  const boardReviewInitial = (await send("Runtime.evaluate", {
    expression: `(() => { const g = ${reviewGroupExpr}; const chips = Array.from(g?.querySelectorAll('.toggle') || []).map((c) => c.textContent?.trim()); return { hasGroup: !!g, chips, anyOn: !!g?.querySelector('.toggle.toggle-on'), hashHasIreview: location.hash.includes('ireview=') }; })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: `(() => { Array.from(${reviewGroupExpr}?.querySelectorAll('.toggle') || []).find((c) => c.textContent?.trim() === 'unresolved')?.click(); })()` });
  await sleep(300);
  const boardReviewOn = (await send("Runtime.evaluate", {
    expression: `(() => { const g = ${reviewGroupExpr}; const on = g?.querySelector('.toggle.toggle-on'); return { hash: location.hash, chipOn: !!on, chipText: on?.textContent?.trim() || null }; })()`,
    returnByValue: true,
  })).result.value || {};
  // Live page — the realtime webhook feed. It seeds from /api/live-snapshot
  // (mocked above), so the smoke exercises the seed -> render path and the
  // event-link precision (an event-level comment url vs a parent target url),
  // plus confirms the receiver probe surfaces the Live nav tab. Mock Tauri for
  // this section so the Live hook chooses polling, matching the desktop/mobile
  // app path that cannot hold an SSE stream.
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(100);
  await send("Runtime.evaluate", {
    expression: "Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true }); location.hash = '#/live'",
  });
  await sleep(300);
  const liveHtml = await waitHtml("document.querySelector('.live-page .live-feed')");
  await captureOutboundLinks('Live', ['.live-card .live-rank-name[href]', '.live-event-repo a']);
  const liveFilterViewport = (await send("Runtime.evaluate", {
    expression: "({ width: innerWidth, height: innerHeight, x: scrollX, y: scrollY })", returnByValue: true,
  })).result.value;
  for (const width of [360, 412, 1440]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(160);
    const menus = (await send("Runtime.evaluate", {
      expression: `(async () => {
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        const observed = [];
        for (const label of ['Repo', 'People']) {
          const button = [...document.querySelectorAll('.live-selects .ms-button')].find(el => el.getAttribute('aria-label')?.startsWith(label + ':'));
          button?.scrollIntoView({ block: 'center', inline: 'nearest' });
          button?.click();
          await frame(); await frame();
          const panel = button?.parentElement?.querySelector('.ms-menu');
          const rect = panel?.getBoundingClientRect();
          const link = panel?.querySelector('.ms-option-outbound a');
          const linkRect = link?.getBoundingClientRect();
          const target = linkRect ? document.elementFromPoint(linkRect.left + linkRect.width / 2, linkRect.top + linkRect.height / 2) : null;
          observed.push({ label, left: rect?.left, right: rect?.right, viewport: document.documentElement.clientWidth,
            overflow: panel ? panel.scrollWidth - panel.clientWidth : null, reachable: !!link && (target === link || link.contains(target)) });
          button?.click();
          await frame();
        }
        return observed;
      })()`, awaitPromise: true, returnByValue: true,
    })).result.value || [];
    destinationMenuChecks.push([menus.length === 2 && menus.every(menu => menu.left >= 7.5 && menu.right <= menu.viewport - 7.5 && menu.overflow <= 1 && menu.reachable),
      `Live: Repo/People menus fit viewport gutters and expose reachable outbound arrows at ${width}px (${JSON.stringify(menus)})`]);
  }
  await send("Emulation.setDeviceMetricsOverride", { width: liveFilterViewport.width, height: liveFilterViewport.height, deviceScaleFactor: 1, mobile: false });
  await sleep(160);
  await send("Runtime.evaluate", { expression: `scrollTo(${liveFilterViewport.x}, ${liveFilterViewport.y})` });
  await sleep(120); // let the auto-select effect populate the detail pane
  await captureTitleLinkHitTarget("live detail", ".live-page .live-detail-title-link", ".live-detail-title");
  await captureSelectionSurface('Live', '.live-event-selected');
  const live = (await send("Runtime.evaluate", {
    expression: `(() => {
      const page = document.querySelector('.live-page');
      const rows = Array.from(document.querySelectorAll('.live-feed .live-event'));
      // master-detail: the precise permalink now lives on the selected event's
      // detail TITLE link (auto-followed newest = the comment row).
      const detailLink = document.querySelector('.live-detail .live-detail-title-link')?.getAttribute('href') || '';
      const detailAvatar = document.querySelector('.live-detail .live-avatar');
      const detailAvatarImg = detailAvatar?.querySelector('img');
      const feedRect = document.querySelector('.live-feed')?.getBoundingClientRect();
      const detailPaneRect = document.querySelector('.live-detail')?.getBoundingClientRect();
      const detailCardRect = document.querySelector('.live-detail-card')?.getBoundingClientRect();
      const firstRowRect = rows[0]?.getBoundingClientRect();
      const status = document.querySelector('.live-status');
      const avatar = rows[0]?.querySelector('.live-avatar');
      const avatarImg = avatar?.querySelector('img');
      const selectedRow = rows.find((row) => row.classList.contains('live-event-selected')) || rows[0] || null;
      const unselectedRow = rows.find((row) => !row.classList.contains('live-event-selected')) || null;
      const accent = (row) => {
        if (!row) return { width: 0, opacity: 0, background: '', expectedBackground: '', rowBackground: '', category: '', matchesCategory: false };
        const before = getComputedStyle(row, '::before');
        const base = getComputedStyle(row);
        const category = row.dataset.category || '';
        const probe = document.createElement('span');
        probe.style.backgroundColor = 'var(--cat-' + category + ')';
        row.appendChild(probe);
        const expectedBackground = getComputedStyle(probe).backgroundColor || '';
        probe.remove();
        const background = before.backgroundColor || '';
        return {
          width: parseFloat(before.width || '0') || 0,
          opacity: Number(before.opacity || '0') || 0,
          background,
          expectedBackground,
          category,
          matchesCategory: background === expectedBackground,
          rowBackground: base.backgroundColor || '',
        };
      };
      const selectedAccent = accent(selectedRow);
      const unselectedAccent = accent(unselectedRow);
      const detailTargetTitle = document.querySelector('.live-detail-target-title');
      return {
        rendered: !!page,
        rows: rows.length,
        rowText: rows.map((row) => row.textContent || ''),
        rowTargetTitles: rows.map((row) => row.querySelector('.live-event-target-title')?.textContent?.trim() || ''),
        detailTargetTitle: detailTargetTitle?.textContent?.trim() || '',
        detailTargetTitleFontSize: detailTargetTitle ? getComputedStyle(detailTargetTitle).fontSize : '',
        detailTargetLink: detailTargetTitle?.querySelector('a')?.getAttribute('href') || '',
        detailLink,
        avatarHref: avatar?.getAttribute('href') || '',
        avatarImgSrc: avatarImg?.getAttribute('src') || '',
        avatarLabel: avatar?.getAttribute('aria-label') || avatar?.getAttribute('title') || '',
        avatarDotContent: avatar ? getComputedStyle(avatar, '::after').content : '',
        detailAvatarHref: detailAvatar?.getAttribute('href') || '',
        detailAvatarImgSrc: detailAvatarImg?.getAttribute('src') || '',
        detailAvatarLabel: detailAvatar?.getAttribute('aria-label') || detailAvatar?.getAttribute('title') || '',
        detailAvatarDotContent: detailAvatar ? getComputedStyle(detailAvatar, '::after').content : '',
        selectedAccent,
        unselectedAccent,
        feedHeight: feedRect?.height || 0,
        feedWidth: Math.round(feedRect?.width || 0),
        feedTop: feedRect?.top || 0,
        feedBottom: feedRect?.bottom || 0,
        detailPaneHeight: detailPaneRect?.height || 0,
        detailPaneWidth: Math.round(detailPaneRect?.width || 0),
        detailCardHeight: detailCardRect?.height || 0,
        detailCardFillsPane: !!(detailPaneRect && detailCardRect) && detailCardRect.height >= detailPaneRect.height - 2,
        firstRowTop: firstRowRect?.top || 0,
        firstRowBottom: firstRowRect?.bottom || 0,
        documentScrollHeight: document.documentElement.scrollHeight,
        documentClientHeight: document.documentElement.clientHeight,
        activityText: document.querySelector('.live-card-rate .live-figure')?.textContent?.replace(/\\s+/g, '') || '',
        bufferText: Array.from(document.querySelectorAll('.live-card'))
          .find((card) => card.querySelector('.live-card-label')?.textContent?.trim() === 'Buffer')
          ?.querySelector('.live-figure')?.textContent?.replace(/\\s+/g, '') || '',
        bufferRanks: Array.from((Array.from(document.querySelectorAll('.live-card'))
          .find((card) => card.querySelector('.live-card-label')?.textContent?.trim() === 'Buffer'))
          ?.querySelectorAll('.live-rank-item') || [])
          .map((node) => node.getAttribute('aria-label') || ''),
        repoRanks: Array.from((Array.from(document.querySelectorAll('.live-card'))
          .find((card) => card.querySelector('.live-card-label')?.textContent?.trim() === 'Active now'))
          ?.querySelectorAll('.live-rank-item') || [])
          .map((node) => node.getAttribute('aria-label') || ''),
        statusText: status?.textContent?.trim() || '',
        statusUnavailable: (status?.textContent || '').includes('Unavailable'),
        statusHasTransport: /\\(polling\\)|\\bPOLL\\b/.test(status?.textContent || ''),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await sleep(3300);
  const liveSnapshotAfterPoll = await liveSnapshotState();
  // Exact rank values must appear immediately on pointer hover instead of
  // relying on the browser's delayed native title bubble.
  const liveRankHoverTarget = (await send("Runtime.evaluate", {
    expression: `(() => {
      const card = Array.from(document.querySelectorAll('.live-card'))
        .find((node) => node.querySelector('.live-card-label')?.textContent?.trim() === 'Buffer');
      const avatar = card?.querySelector('.live-rank-item .live-avatar');
      const rect = avatar?.getBoundingClientRect();
      return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null;
    })()`,
    returnByValue: true,
  })).result.value || null;
  if (liveRankHoverTarget) {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...liveRankHoverTarget });
    await sleep(120);
  }
  const liveRankHover = (await send("Runtime.evaluate", {
    expression: `(() => {
      const card = Array.from(document.querySelectorAll('.live-card'))
        .find((node) => node.querySelector('.live-card-label')?.textContent?.trim() === 'Buffer');
      const tip = card?.querySelector('.live-rank-item:hover .live-rank-tooltip');
      const avatar = card?.querySelector('.live-rank-item:hover .live-avatar');
      const style = tip ? getComputedStyle(tip) : null;
      // The name tip under a REAL hover: it must actually paint, not merely
      // exist. It lives inside .live-rank-footer, so this is what proves the
      // footer does not clip it away.
      const nameTip = card?.querySelector('.live-rank-item:hover .rank-name-tip');
      const nameStyle = nameTip ? getComputedStyle(nameTip) : null;
      const nameRect = nameTip ? nameTip.getBoundingClientRect() : null;
      const footer = card?.querySelector('.live-rank-item:hover .live-rank-footer');
      const footerRect = footer ? footer.getBoundingClientRect() : null;
      // Walk the ancestors for a real clipper, so a future overflow:hidden added
      // anywhere above the tip fails here instead of silently hiding it.
      let clipper = null;
      for (let n = nameTip?.parentElement; n && n !== document.body; n = n.parentElement) {
        const o = getComputedStyle(n);
        if (o.overflow !== 'visible' || o.overflowX !== 'visible' || o.overflowY !== 'visible') {
          clipper = n.className;
          break;
        }
      }
      return {
        text: tip?.textContent?.trim() || '',
        visible: !!style && style.visibility !== 'hidden' && Number(style.opacity) > 0,
        cursor: avatar ? getComputedStyle(avatar).cursor : '',
        tag: avatar?.tagName || '',
        href: avatar?.getAttribute('href') || '',
        nameText: nameTip?.textContent?.trim() || '',
        nameVisible: !!nameStyle && nameStyle.visibility !== 'hidden' && Number(nameStyle.opacity) > 0,
        nameWidth: nameRect ? Math.round(nameRect.width) : 0,
        nameHeight: nameRect ? Math.round(nameRect.height) : 0,
        // The tip sits BELOW the footer, so a clipped one would be pinned to the
        // footer's own bottom edge instead of clearing it.
        nameBelowFooter: !!nameRect && !!footerRect && nameRect.top >= footerRect.bottom - 1,
        clipper,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // #356 review regression: tapping a sparkline bar must SELECT it on the FIRST
  // activation. The button focuses before the click fires, so a toggle-on-click
  // would clear it (first tap a no-op). Drive focus()+click() — the touch/keyboard
  // sequence — on one bar, then read the rate caption: it must show that bucket's
  // window, not the default "events per 10m · last 5h".
  await send("Runtime.evaluate", {
    expression: `(() => {
      const bars = document.querySelectorAll('.live-card-rate .live-spark-bar');
      const bar = bars[bars.length - 2] || bars[0];
      if (bar) { bar.focus(); bar.click(); }
    })()`,
  });
  await sleep(120);
  const sparkTap = (await send("Runtime.evaluate", {
    expression: `(() => {
      const caption = document.querySelector('.live-card-rate .live-card-sub')?.textContent?.trim() || '';
      const bars = document.querySelectorAll('.live-card-rate .live-spark-bar').length;
      return JSON.stringify({ bars, caption, isDefault: caption === 'events per 10m · last 5h' });
    })()`,
    returnByValue: true,
  })).result.value || null;
  // Select the second feed row (the change-request event carrying only a target
  // url) and confirm its detail shows the /pull/ fallback link.
  await send("Runtime.evaluate", { expression: "document.querySelectorAll('.live-feed .live-event')[1] && document.querySelectorAll('.live-feed .live-event')[1].click()" });
  await sleep(150);
  const liveFallbackLink = (await send("Runtime.evaluate", {
    expression: "document.querySelector('.live-detail .live-detail-title-link')?.getAttribute('href') || ''",
    returnByValue: true,
  })).result.value || "";
  // Settings -> Live event types: hide the comment category through the real UI,
  // then confirm Live drops the comment row/chip while the raw pulse still counts
  // the full 5h stream. Restore it before the mobile Live checks below.
  await send("Runtime.evaluate", { expression: "location.hash = '#/settings'" });
  await sleep(300);
  await waitHtml("document.querySelector('.settings-page .settings-type')");
  const hideCommentType = await waitValue(`(() => {
    const row = Array.from(document.querySelectorAll('.settings-type')).find((el) => el.textContent?.trim() === 'comment');
    const box = row?.querySelector('input');
    if (!box || !box.checked) return null;
    box.click();
    return true;
  })()`);
  await sleep(200);
  await send("Runtime.evaluate", { expression: "location.hash = '#/live'" });
  await sleep(300);
  await waitHtml("document.querySelector('.live-page .live-feed')");
  const liveHiddenType = (await send("Runtime.evaluate", {
    expression: `(() => {
      const cardValue = (label) => Array.from(document.querySelectorAll('.live-card'))
        .find((card) => card.querySelector('.live-card-label')?.textContent?.trim() === label)
        ?.querySelector('.live-figure')?.textContent?.replace(/\\s+/g, '') || '';
      const catLabels = Array.from(document.querySelectorAll('.live-cats .live-cat'))
        .map((el) => el.textContent?.replace(/\\d+$/, '').trim().toLowerCase() || '');
      const rowCategories = Array.from(document.querySelectorAll('.live-feed .live-event-category'))
        .map((el) => el.textContent?.trim().toLowerCase() || '');
      return {
        toggled: ${hideCommentType ? "true" : "false"},
        rows: document.querySelectorAll('.live-feed .live-event').length,
        allCount: document.querySelector('.live-cat-all .live-cat-n')?.textContent?.trim() || '',
        hasCommentChip: catLabels.includes('comment'),
        hasCommentRow: rowCategories.includes('comment'),
        activityText: cardValue('Activity'),
        bufferText: cardValue('Buffer'),
        bufferRanks: Array.from((Array.from(document.querySelectorAll('.live-card'))
          .find((card) => card.querySelector('.live-card-label')?.textContent?.trim() === 'Buffer'))
          ?.querySelectorAll('.live-rank-item') || [])
          .map((node) => node.getAttribute('aria-label') || ''),
        repoRanks: Array.from((Array.from(document.querySelectorAll('.live-card'))
          .find((card) => card.querySelector('.live-card-label')?.textContent?.trim() === 'Active now'))
          ?.querySelectorAll('.live-rank-item') || [])
          .map((node) => node.getAttribute('aria-label') || ''),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "location.hash = '#/settings'" });
  await sleep(300);
  await waitHtml("document.querySelector('.settings-page .settings-type')");
  await send("Runtime.evaluate", {
    expression: `(() => {
      const row = Array.from(document.querySelectorAll('.settings-type')).find((el) => el.textContent?.trim() === 'comment');
      const box = row?.querySelector('input');
      if (box && !box.checked) box.click();
    })()`,
  });
  await sleep(200);
  await send("Runtime.evaluate", { expression: "location.hash = '#/live'" });
  await sleep(300);
  await waitHtml("document.querySelectorAll('.live-feed .live-event').length >= 2");
  liveSnapshotRankFit = true;
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
  await sleep(200);
  // Between the narrow tier (<=760px) and the wide rail (>=1212px) the filter
  // toggle groups used to stay one unwrapped row, so a long `action` group
  // widened the whole page -- a landscape handheld (833px) scrolled sideways.
  const activityMidWidthFilters = [];
  for (const width of [761, 833, 1024, 1211]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 704, deviceScaleFactor: 1, mobile: false });
    await sleep(120);
    activityMidWidthFilters.push((await send("Runtime.evaluate", {
      expression: `(() => {
        const groups = Array.from(document.querySelectorAll('.controls > .filter-groups .toggle-group')).filter((g) => g.getClientRects().length > 0);
        // The sample contract carries fewer actions than a live board, so pad
        // the longest group with inert clones to a live-sized row, measure,
        // then remove them before React sees the DOM again.
        const longest = groups.reduce((a, g) => (g.querySelectorAll('.toggle').length > (a?.querySelectorAll('.toggle').length ?? -1) ? g : a), null);
        const clones = [];
        const sample = longest?.querySelector('.toggle');
        while (sample && longest.querySelectorAll('.toggle').length < 12) {
          const clone = sample.cloneNode(true);
          clone.textContent = 'changes_requested';
          longest.appendChild(clone);
          clones.push(clone);
        }
        const result = {
          width: innerWidth,
          groups: groups.length,
          maxToggles: longest?.querySelectorAll('.toggle').length ?? 0,
          groupsFit: groups.every((g) => g.getBoundingClientRect().right <= innerWidth + 1),
          noHorizontalOverflow: document.documentElement.scrollWidth <= innerWidth,
        };
        for (const clone of clones) clone.remove();
        return result;
      })()`,
      returnByValue: true,
    })).result.value || { width });
  }
  await send("Emulation.setDeviceMetricsOverride", { width: 1024, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(120);
  await send("Runtime.evaluate", { expression: "location.hash = '#/live'" });
  await sleep(500);
  await waitHtml("document.querySelectorAll('.live-rank-item').length >= 6");
  const liveRankFit = (await send("Runtime.evaluate", {
    expression: `(() => {
      const pulse = document.querySelector('.live-pulse');
      const pulseStyle = pulse ? getComputedStyle(pulse) : null;
      const charts = Array.from(document.querySelectorAll('.live-rank-chart'));
      const chartFits = charts.map((chart) => ({
        label: chart.closest('.live-card')?.querySelector('.live-card-label')?.textContent?.trim() || '',
        clientWidth: chart.clientWidth,
        scrollWidth: chart.scrollWidth,
        display: getComputedStyle(chart).display,
      }));
      return {
        columns: pulseStyle?.gridTemplateColumns || '',
        chartFits,
        allFit: chartFits.length >= 2 && chartFits.every((chart) => chart.display !== 'none' && chart.scrollWidth <= chart.clientWidth + 1),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // The foldable in landscape with the Android wide-layout setting ON: the
  // viewport is pinned to WIDE_VIEWPORT_WIDTH (1280) and comes out 1280x891.
  // That is too WIDE for the narrow tier and too TALL for the short one, so the
  // compact chrome never engages -- and the metric strip's disclosure used to be
  // revealed only by that tier, leaving ~300px of cards that could not be
  // dismissed and a feed sliver under them. The CSS assertion in
  // layout-tier.test.ts proves the button is displayed; this proves it WORKS:
  // that a viewer can press it and the strip actually goes away.
  await send("Runtime.evaluate", {
    expression: "try { localStorage.removeItem('symphony-board:live-pulse-open'); } catch (e) {} location.hash = '#/activity'",
  });
  await sleep(150);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 891, deviceScaleFactor: 1, mobile: false });
  await sleep(150);
  await send("Runtime.evaluate", { expression: "location.hash = '#/live'" });
  await sleep(400);
  await waitHtml("document.querySelector('.live-page .live-feed .live-event')");
  const liveForcedWideAtRest = (await send("Runtime.evaluate", {
    expression: `(() => {
      const pulse = document.querySelector('.live-pulse');
      const disclosure = document.querySelector('.live-pulse-disclosure');
      const headerRect = document.querySelector('.live-header')?.getBoundingClientRect();
      const disclosureRect = disclosure?.getBoundingClientRect();
      const feedRect = document.querySelector('.live-feed')?.getBoundingClientRect();
      return {
        // Open by default here: 891px clears the short tier, so this viewport is
        // not one the app should be folding away on its own.
        pulseOpen: pulse?.dataset.open || '',
        pulseDisplay: pulse ? getComputedStyle(pulse).display : '',
        disclosureDisplay: disclosure ? getComputedStyle(disclosure).display : '',
        disclosureInHeader: disclosure?.closest('.live-header') != null,
        disclosureRightGap: Math.round((headerRect?.right ?? 0) - (disclosureRect?.right ?? 0)),
        disclosureHeaderCenterDelta: Math.round(Math.abs(
          ((headerRect?.top ?? 0) + (headerRect?.height ?? 0) / 2) -
          ((disclosureRect?.top ?? 0) + (disclosureRect?.height ?? 0) / 2),
        )),
        pulseHeight: Math.round(pulse?.getBoundingClientRect().height ?? 0),
        feedHeight: Math.round(feedRect?.height ?? 0),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelector('.live-pulse-disclosure')?.click()" });
  await waitHtml("document.querySelector('.live-pulse')?.dataset.open === 'false'");
  await sleep(150);
  const liveForcedWideCollapsed = (await send("Runtime.evaluate", {
    expression: `(() => {
      const pulse = document.querySelector('.live-pulse');
      const feedRect = document.querySelector('.live-feed')?.getBoundingClientRect();
      return {
        pulseOpen: pulse?.dataset.open || '',
        pulseDisplay: pulse ? getComputedStyle(pulse).display : '',
        feedHeight: Math.round(feedRect?.height ?? 0),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // A foldable's inner screen: 933x704 CSS px clears every WIDTH breakpoint (the
  // two-pane split included) but is far too short for the full desktop chrome.
  // Before the compact-chrome tier the metric strip left the feed ~93px — less
  // than one row — and because a pane ends at the viewport bottom the document
  // had nothing to scroll either, so the feed was simply unreachable.
  // Drop the remembered metrics choice first: this asserts FIRST-RUN behavior on
  // such a device, and earlier desktop sections have already persisted "open".
  await send("Runtime.evaluate", {
    expression: "try { localStorage.removeItem('symphony-board:live-pulse-open'); } catch (e) {} location.hash = '#/activity'",
  });
  await sleep(150);
  await send("Emulation.setDeviceMetricsOverride", { width: 933, height: 704, deviceScaleFactor: 1, mobile: false });
  await sleep(150);
  await send("Runtime.evaluate", { expression: "location.hash = '#/live'" });
  await sleep(400);
  // A row slides in from above; measure where it comes to rest.
  await waitHtml("document.querySelector('.live-page .live-feed .live-event')?.getAnimations().every((a) => a.animationName !== 'live-enter')");
  const liveFoldable = (await send("Runtime.evaluate", {
    expression: `(() => {
      const feed = document.querySelector('.live-feed');
      const feedRect = feed?.getBoundingClientRect();
      const rows = Array.from(document.querySelectorAll('.live-feed .live-event'));
      const firstRow = rows[0]?.getBoundingClientRect();
      const pulse = document.querySelector('.live-pulse');
      const disclosure = document.querySelector('.live-pulse-disclosure');
      const headerRect = document.querySelector('.live-header')?.getBoundingClientRect();
      const headerMainRect = document.querySelector('.live-header-main')?.getBoundingClientRect();
      const disclosureRect = disclosure?.getBoundingClientRect();
      const split = document.querySelector('.live-split');
      const doc = document.documentElement;
      const collapsed = {
        feedHeight: Math.round(feedRect?.height ?? 0),
        rows: rows.length,
        firstRowFits: !!firstRow && !!feedRect && firstRow.top >= feedRect.top - 1 && firstRow.bottom <= feedRect.bottom + 1,
        pulseOpen: pulse?.dataset.open || '',
        pulseDisplay: pulse ? getComputedStyle(pulse).display : '',
        disclosureDisplay: disclosure ? getComputedStyle(disclosure).display : '',
        disclosureBelowHeaderMain: (disclosureRect?.top ?? 0) >= (headerMainRect?.bottom ?? Infinity),
        disclosureLeftGap: Math.round((disclosureRect?.left ?? 0) - (headerRect?.left ?? 0)),
        disclosureRightGap: Math.round((headerRect?.right ?? 0) - (disclosureRect?.right ?? 0)),
        splitColumns: split ? (getComputedStyle(split).gridTemplateColumns || '').split(' ').length : 0,
        scrollHeight: doc.scrollHeight,
        clientHeight: doc.clientHeight,
        canScroll: doc.scrollHeight > doc.clientHeight + 2,
      };
      return collapsed;
    })()`,
    returnByValue: true,
  })).result.value || {};
  // Short-wide Live is a two-stage scroller: the document first dismisses the
  // brand/header/filter chrome while the panes grow to the sticky tabs, then the
  // feed and detail retain their own bounded scrolling. This is the touch-first
  // landscape behavior Settings already gets from natural document flow.
  await send("Runtime.evaluate", {
    expression: `(() => {
      const feed = document.querySelector('.live-feed');
      if (!feed || typeof TouchEvent !== 'function') return false;
      const point = (y) => {
        const init = {
          identifier: 1, target: feed,
          clientX: 200, clientY: y, pageX: 200, pageY: y, screenX: 200, screenY: y,
          radiusX: 1, radiusY: 1, rotationAngle: 0, force: 1,
        };
        return typeof Touch === 'function' ? new Touch(init) : init;
      };
      const start = point(650);
      const move = point(50);
      feed.dispatchEvent(new TouchEvent('touchstart', {
        bubbles: true, cancelable: true,
        touches: [start], targetTouches: [start], changedTouches: [start],
      }));
      feed.dispatchEvent(new TouchEvent('touchmove', {
        bubbles: true, cancelable: true,
        touches: [move], targetTouches: [move], changedTouches: [move],
      }));
      feed.dispatchEvent(new TouchEvent('touchend', {
        bubbles: true, cancelable: true,
        touches: [], targetTouches: [], changedTouches: [move],
      }));
      return true;
    })()`,
  });
  await sleep(250);
  const liveFoldableCollapsedScrolled = (await send("Runtime.evaluate", {
    expression: `(() => {
      const feed = document.querySelector('.live-feed');
      const split = document.querySelector('.live-split');
      const tabs = document.querySelector('.page-tabs');
      return {
        scrollY: Math.round(window.scrollY),
        feedHeight: Math.round(feed?.getBoundingClientRect().height ?? 0),
        feedScrollHeight: Math.round(feed?.scrollHeight ?? 0),
        splitTop: Math.round(split?.getBoundingClientRect().top ?? 0),
        tabsBottom: Math.round(tabs?.getBoundingClientRect().bottom ?? 0),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "window.scrollTo(0, 0)" });
  await sleep(120);
  // Now expand the strip the way a viewer would, as its own step; the follow-up
  // probe checks the feed stays reachable (pane floor + a document that can scroll
  // to it).
  await send("Runtime.evaluate", { expression: "document.querySelector('.live-pulse-disclosure')?.click()" });
  await waitHtml("document.querySelector('.live-pulse')?.dataset.open === 'true'");
  await sleep(150);
  const liveFoldableExpanded = (await send("Runtime.evaluate", {
    expression: `(() => {
      const feedRect = document.querySelector('.live-feed')?.getBoundingClientRect();
      const pulse = document.querySelector('.live-pulse');
      const doc = document.documentElement;
      return {
        pulseOpen: pulse?.dataset.open || '',
        pulseVisible: pulse ? getComputedStyle(pulse).display !== 'none' : false,
        feedHeight: Math.round(feedRect?.height ?? 0),
        scrollHeight: doc.scrollHeight,
        clientHeight: doc.clientHeight,
        canScroll: doc.scrollHeight > doc.clientHeight + 2,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // Expanded metrics use the same two-stage model: page scroll reclaims chrome,
  // and the pane grows into the newly available viewport instead of keeping the
  // cramped at-rest height.
  await send("Runtime.evaluate", { expression: "window.scrollTo(0, Math.floor(document.documentElement.scrollHeight / 2))" });
  await sleep(250);
  const liveFoldableScrolled = (await send("Runtime.evaluate", {
    expression: `(() => {
      const doc = document.documentElement;
      return {
        scrollY: Math.round(window.scrollY),
        feedHeight: Math.round(document.querySelector('.live-feed')?.getBoundingClientRect().height ?? 0),
        scrollHeight: doc.scrollHeight,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "window.scrollTo(0, 0)" });
  await sleep(120);
  // The compact tier is keyed on height, so it also catches a maximized browser on
  // a 1366x768 laptop (~640px of viewport). Live is the tab that gains most there,
  // but the tier also folds the read-only stats strips on Board and Repo analytics
  // — deliberate, and asserted here because every other short-viewport probe in
  // this script visits Live only.
  await send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 640, deviceScaleFactor: 1, mobile: false });
  await sleep(150);
  await send("Runtime.evaluate", { expression: "location.hash = '#/board'" });
  await sleep(400);
  await waitHtml("document.querySelector('.board-lanes')");
  const shortDesktopStats = (await send("Runtime.evaluate", {
    expression: `(() => {
      const onScreen = (node) => !!node && !!node.offsetParent && node.getBoundingClientRect().height > 0;
      const disclosure = document.querySelector('.stats-disclosure');
      // Measure .stats, not .stats-body: on a roomy viewport the wrapper is
      // display:contents, which generates no box at all, so it would read as
      // off-screen while the strip it wraps is plainly visible.
      const body = document.querySelector('.stats');
      const before = { disclosureOnScreen: onScreen(disclosure), bodyOnScreen: onScreen(body) };
      disclosure?.click();
      return before;
    })()`,
    returnByValue: true,
  })).result.value || {};
  await sleep(200);
  const shortDesktopStatsExpanded = (await send("Runtime.evaluate", {
    expression: `(() => {
      const onScreen = (node) => !!node && !!node.offsetParent && node.getBoundingClientRect().height > 0;
      return { bodyOnScreen: onScreen(document.querySelector('.stats')) };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // ...and the converse: a roomy desktop still shows the same strip inline, with no
  // disclosure at all.
  await send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(150);
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
  await sleep(150);
  await send("Runtime.evaluate", { expression: "location.hash = '#/board'" });
  await sleep(400);
  await waitHtml("document.querySelector('.board-lanes')");
  const roomyDesktopStats = (await send("Runtime.evaluate", {
    expression: `(() => {
      const onScreen = (node) => !!node && !!node.offsetParent && node.getBoundingClientRect().height > 0;
      return {
        disclosureOnScreen: onScreen(document.querySelector('.stats-disclosure')),
        bodyOnScreen: onScreen(document.querySelector('.stats')),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Emulation.setDeviceMetricsOverride", { width: 384, height: 854, deviceScaleFactor: 3, mobile: true });
  await sleep(150);
  // Bounce through another route first: re-assigning the hash to the value it
  // already holds fires no hashchange, so LivePage would NOT remount and this
  // section would silently inherit the previous one's disclosure state.
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
  await sleep(150);
  await send("Runtime.evaluate", { expression: "location.hash = '#/live'" });
  await sleep(300);
  await waitHtml("document.querySelector('.live-page .live-feed .live-event')");
  const liveMobileCards = (await send("Runtime.evaluate", {
    expression: `(() => {
      const card = (label) => Array.from(document.querySelectorAll('.live-card'))
        .find((node) => node.querySelector('.live-card-label')?.textContent?.trim() === label);
      const buffer = card('Buffer');
      const active = card('Active now');
      const visible = (node) => !!node && !!node.offsetParent && node.getBoundingClientRect().height > 0;
      return {
        bufferChartHidden: !visible(buffer?.querySelector('.live-rank-chart')),
        activeChartHidden: !visible(active?.querySelector('.live-rank-chart')),
        bufferMobileSub: buffer?.querySelector('.live-card-sub-mobile')?.textContent?.trim() || '',
        activeMobileSub: active?.querySelector('.live-card-sub-mobile')?.textContent?.trim() || '',
        bufferMobileSubVisible: visible(buffer?.querySelector('.live-card-sub-mobile')),
        activeMobileSubVisible: visible(active?.querySelector('.live-card-sub-mobile')),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", {
    expression: `(() => {
      const repo = Array.from(document.querySelectorAll('.live-selects .ms-button'))
        .find((button) => /Repo/.test(button.textContent || ''));
      repo?.click();
    })()`,
  });
  await sleep(120);
  const liveMobileFilterMenu = (await send("Runtime.evaluate", {
    expression: `(() => {
      const button = Array.from(document.querySelectorAll('.live-selects .ms-button'))
        .find((candidate) => /Repo/.test(candidate.textContent || ''));
      const menu = document.querySelector('.live-selects .ms-menu');
      const rect = menu?.getBoundingClientRect();
      const buttonRect = button?.getBoundingClientRect();
      return {
        buttonEnabled: !!button && !button.disabled,
        menuPresent: !!menu,
        left: rect?.left ?? null,
        right: rect?.right ?? null,
        viewportWidth: window.innerWidth,
        buttonLeft: buttonRect?.left ?? null,
        buttonRight: buttonRect?.right ?? null,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const liveFilterLabelToggles = (await send("Runtime.evaluate", {
    expression: `(() => {
      const label = document.querySelector('.live-selects .ms-option');
      const input = label?.querySelector('input');
      const name = label?.querySelector('.ms-option-label');
      const before = input?.checked;
      name?.addEventListener('click', e => { if (e.target.closest('a')) e.preventDefault(); });
      name?.click();
      const toggled = !!input && input.checked !== before;
      name?.click();
      return { toggled, restored: input?.checked === before, nestedLink: !!label?.querySelector('a, details') };
    })()`, returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.body.click()" });
  await sleep(80);
  await send("Runtime.evaluate", { expression: "document.querySelector('.live-feed .live-event')?.click()" });
  await sleep(180);
  const liveMobileOpen = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.live-split');
      const detail = document.querySelector('.live-detail');
      const back = document.querySelector('.live-detail-back');
      const feed = document.querySelector('.live-feed');
      return {
        detailOpen: split?.getAttribute('data-detail-open') || '',
        detailDisplay: detail ? getComputedStyle(detail).display : '',
        detailPosition: detail ? getComputedStyle(detail).position : '',
        backVisible: back ? getComputedStyle(back).display !== 'none' : false,
        feedRows: feed?.querySelectorAll('.live-event').length || 0,
        hash: location.hash,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const liveMobileDetailState = async (extra = {}) => (await send("Runtime.evaluate", {
    expression: `(() => {
      const selected = document.querySelector('.live-feed .live-event-selected');
      const detailTitle = document.querySelector('.live-detail-title')?.textContent || '';
      const detailLabel = detailTitle.replace('↗', '').trim();
      const shell = document.querySelector('.live-detail-shell');
      const newer = document.querySelector('.live-detail-nav-button[aria-label="Show newer event"]');
      const older = document.querySelector('.live-detail-nav-button[aria-label="Show older event"]');
      const card = document.querySelector('.live-detail-card');
      const nav = document.querySelector('.live-detail-nav');
      const detail = document.querySelector('.live-detail');
      const selectedText = selected?.textContent || '';
      const cardRect = card?.getBoundingClientRect();
      const navRect = nav?.getBoundingClientRect();
      const detailRect = detail?.getBoundingClientRect();
      return Object.assign({
        detailTitle,
        selectedText,
        selectedMatchesDetail: detailLabel.length > 0 && selectedText.includes(detailLabel),
        selectedIndex: selected?.getAttribute('data-feed-index') || '',
        count: document.querySelector('.live-detail-nav-count')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
        motion: shell?.getAttribute('data-motion') || '',
        navButtons: document.querySelectorAll('.live-detail-nav-button').length,
        newerDisabled: newer?.disabled === true,
        olderDisabled: older?.disabled === true,
        navInsideCard: !!(card && nav && card.contains(nav)),
        navTop: Math.round(navRect?.top || 0),
        navBottom: Math.round(navRect?.bottom || 0),
        navViewportBottomGap: Math.round(window.innerHeight - (navRect?.bottom || 0)),
        viewportHeight: window.innerHeight,
        cardBottom: Math.round(cardRect?.bottom || 0),
        cardHeight: Math.round(cardRect?.height || 0),
        cardClientHeight: card?.clientHeight || 0,
        cardScrollHeight: card?.scrollHeight || 0,
        cardScrollTop: card?.scrollTop || 0,
        cardScrollable: !!card && card.scrollHeight > card.clientHeight + 4,
        detailHeight: Math.round(detailRect?.height || 0),
        detailClientHeight: detail?.clientHeight || 0,
        detailScrollHeight: detail?.scrollHeight || 0,
        detailScrollTop: detail?.scrollTop || 0,
      }, ${JSON.stringify(extra)});
    })()`,
    returnByValue: true,
  })).result.value || {};
  const dispatchLiveMobileSwipe = async ({ dx, dy = 4, selector = ".live-detail-card", xRatio = 0.32, yRatio = 0.58, scrollX = null }) => (await send("Runtime.evaluate", {
    expression: `(({ dx, dy, selector, xRatio, yRatio, scrollX }) => {
      const card = document.querySelector('.live-detail-card');
      if (!card) return { dispatched: false, reason: 'missing-card' };
      const target = document.querySelector(selector);
      if (!target) return { dispatched: false, reason: 'missing-target', selector };
      if (scrollX && target instanceof HTMLElement) {
        const maxScrollLeft = Math.max(0, target.scrollWidth - target.clientWidth);
        if (scrollX === 'end') target.scrollLeft = maxScrollLeft;
        else if (scrollX === 'middle') target.scrollLeft = Math.max(0, Math.round(maxScrollLeft / 2));
        else if (scrollX === 'start') target.scrollLeft = 0;
      }
      const rect = target.getBoundingClientRect();
      const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
      const startX = Math.round(clamp(rect.left + Math.min(96, rect.width * xRatio), rect.left + 4, rect.right - 4));
      const startY = Math.round(clamp(rect.top + Math.max(4, Math.min(rect.height - 4, Math.max(24, rect.height * yRatio))), rect.top + 4, rect.bottom - 4));
      const endX = startX + dx;
      const endY = startY + dy;
      const scrollInfo = target instanceof HTMLElement
        ? {
            scrollLeft: Math.round(target.scrollLeft),
            scrollWidth: target.scrollWidth,
            clientWidth: target.clientWidth,
            maxScrollLeft: Math.max(0, Math.round(target.scrollWidth - target.clientWidth)),
          }
        : {};
      try {
        const makeTouch = (x, y) => new Touch({
          identifier: 7,
          target,
          clientX: x,
          clientY: y,
          screenX: x,
          screenY: y,
          pageX: x,
          pageY: y,
          radiusX: 1,
          radiusY: 1,
        });
        const start = makeTouch(startX, startY);
        const end = makeTouch(endX, endY);
        target.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [start], targetTouches: [start], changedTouches: [start] }));
        target.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [end] }));
        return { dispatched: true, method: 'TouchEvent', selector, x: startX, y: startY, dx, dy, ...scrollInfo };
      } catch (error) {
        try {
          const touch = (x, y) => ({ identifier: 7, target, clientX: x, clientY: y, screenX: x, screenY: y, pageX: x, pageY: y });
          const makeEvent = (type, touches, changedTouches) => {
            const event = new Event(type, { bubbles: true, cancelable: true });
            Object.defineProperties(event, {
              touches: { value: touches },
              targetTouches: { value: touches },
              changedTouches: { value: changedTouches },
            });
            return event;
          };
          const start = touch(startX, startY);
          const end = touch(endX, endY);
          target.dispatchEvent(makeEvent('touchstart', [start], [start]));
          target.dispatchEvent(makeEvent('touchend', [], [end]));
          return { dispatched: true, method: 'event-props', selector, x: startX, y: startY, dx, dy, ...scrollInfo };
        } catch (fallbackError) {
          return {
            dispatched: false,
            selector,
            reason: String(error?.message || error),
            fallback: String(fallbackError?.message || fallbackError),
          };
        }
      }
    })(${JSON.stringify({ dx, dy, selector, xRatio, yRatio, scrollX })})`,
    returnByValue: true,
  })).result.value || {};
  const tapLiveMobileNavButton = async (label) => (await send("Runtime.evaluate", {
    expression: `((label) => {
        const button = document.querySelector(\`.live-detail-nav-button[aria-label="\${label}"]\`);
        if (!button) return { clicked: false, reason: 'missing-button', label };
        const rect = button.getBoundingClientRect();
        const x = Math.round(rect.left + rect.width / 2);
        const y = Math.round(rect.top + rect.height / 2);
        const point = {
          clicked: false,
          label,
          disabled: button.disabled === true,
          x,
          y,
          hit: document.elementFromPoint(x, y)?.className || null,
        };
        if (point.disabled) return point;
        try {
          const makeTouch = (target) => new Touch({
            identifier: 11,
            target,
            clientX: x,
            clientY: y,
            screenX: x,
            screenY: y,
            pageX: x,
            pageY: y,
            radiusX: 1,
            radiusY: 1,
          });
          const touch = makeTouch(button);
          button.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [touch], targetTouches: [touch], changedTouches: [touch] }));
          button.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [touch] }));
          return { ...point, clicked: true, method: 'TouchEvent' };
        } catch (error) {
          const touch = { identifier: 11, target: button, clientX: x, clientY: y, screenX: x, screenY: y, pageX: x, pageY: y };
          const makeEvent = (type, touches, changedTouches) => {
            const event = new Event(type, { bubbles: true, cancelable: true });
            Object.defineProperties(event, {
              touches: { value: touches },
              targetTouches: { value: touches },
              changedTouches: { value: changedTouches },
            });
            return event;
          };
          button.dispatchEvent(makeEvent('touchstart', [touch], [touch]));
          button.dispatchEvent(makeEvent('touchend', [], [touch]));
          return { ...point, clicked: true, method: 'event-props', reason: String(error?.message || error) };
        }
      })(${JSON.stringify(label)})`,
    returnByValue: true,
  })).result.value || {};
  const liveMobileBeforeNavScroll = (await send("Runtime.evaluate", {
    expression: `(() => {
      const card = document.querySelector('.live-detail-card');
      if (!card) return 0;
      card.style.paddingBottom = '1400px';
      card.scrollTop = card.scrollHeight;
      return card.scrollTop;
    })()`,
    returnByValue: true,
  })).result.value || 0;
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await sleep(120);
  const liveMobileOlderClick = await tapLiveMobileNavButton("Show older event");
  await sleep(300);
  await send("Runtime.evaluate", {
    expression: "(() => { const card = document.querySelector('.live-detail-card'); if (card) card.style.paddingBottom = ''; })()",
  });
  await sleep(60);
  const liveMobileNav = await liveMobileDetailState({ click: liveMobileOlderClick });
  const liveMobileReducedMotion = (await send("Runtime.evaluate", {
    expression: `(() => {
      const shell = document.querySelector('.live-detail-shell');
      const style = shell ? getComputedStyle(shell) : null;
      return {
        matches: matchMedia('(prefers-reduced-motion: reduce)').matches,
        motion: shell?.getAttribute('data-motion') || '',
        animationName: style?.animationName || '',
        animationDuration: style?.animationDuration || '',
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
  await sleep(120);
  const liveMobileSwipeDispatch = await dispatchLiveMobileSwipe({ dx: 112 });
  await sleep(300);
  const liveMobileSwipe = await liveMobileDetailState({ dispatch: liveMobileSwipeDispatch });
  const liveMobileLeftSwipeDispatch = await dispatchLiveMobileSwipe({ dx: -112 });
  await sleep(300);
  const liveMobileLeftSwipe = await liveMobileDetailState({ dispatch: liveMobileLeftSwipeDispatch });
  // With the long delivery-review body open, assert react-markdown 10 renders
  // its GFM table AND runs the raw-HTML pipeline through the hardened sanitize
  // schema: safe inline tags (<kbd>/<sub>) survive, while <script>, <img>, and
  // javascript: hrefs are stripped and no XSS payload executed.
  const liveMarkdownSanitize = (await send("Runtime.evaluate", {
    expression: `(() => {
      const body = document.querySelector('.live-detail-body');
      const html = body?.innerHTML || '';
      return {
        hasTable: !!body?.querySelector('table'),
        keepsSafeRawTag: !!(body?.querySelector('kbd') && body?.querySelector('sub')),
        stripsScript: !html.includes('<script'),
        stripsImg: !body?.querySelector('img'),
        // Safe tags survive but event-handler attributes on them are stripped.
        stripsEventHandler: !body?.querySelector('[onclick]'),
        // Unsafe links keep their readable text as a span, without an outbound target.
        linkRendered: Array.from(body?.querySelectorAll('span') || []).some((a) => (a.textContent || '').includes('tracking link')),
        stripsJsHref: !Array.from(body?.querySelectorAll('a[href]') || []).some((a) => /^\\s*javascript:/i.test(a.getAttribute('href') || '')),
        xssNotExecuted: typeof window.__xss === 'undefined',
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const liveMobileTableMidSwipeDispatch = await dispatchLiveMobileSwipe({ dx: -112, selector: ".live-detail-body table", yRatio: 0.08, scrollX: "middle" });
  await sleep(300);
  const liveMobileTableMidSwipe = await liveMobileDetailState({ dispatch: liveMobileTableMidSwipeDispatch });
  const liveMobileTableEdgeSwipeDispatch = await dispatchLiveMobileSwipe({ dx: -112, selector: ".live-detail-body table", yRatio: 0.08, scrollX: "end" });
  await sleep(300);
  const liveMobileTableEdgeSwipe = await liveMobileDetailState({ dispatch: liveMobileTableEdgeSwipeDispatch });
  const liveMobileAfterTableReturnDispatch = await dispatchLiveMobileSwipe({ dx: 112 });
  await sleep(300);
  const liveMobileAfterTableReturn = await liveMobileDetailState({ dispatch: liveMobileAfterTableReturnDispatch });
  const liveMobileIgnoredLinkSwipeDispatch = await dispatchLiveMobileSwipe({ dx: 112, selector: ".live-detail-title-link" });
  await sleep(300);
  const liveMobileIgnoredLinkSwipe = await liveMobileDetailState({ dispatch: liveMobileIgnoredLinkSwipeDispatch });
  const liveMobileOverlaySwipeDispatch = await dispatchLiveMobileSwipe({ dx: 112, selector: ".live-detail", yRatio: 0.86 });
  await sleep(300);
  const liveMobileOverlaySwipe = await liveMobileDetailState({ dispatch: liveMobileOverlaySwipeDispatch });
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
  await sleep(250);
  const liveMobileAway = (await send("Runtime.evaluate", {
    expression: `(() => ({
      hash: location.hash,
      activityVisible: !!document.querySelector('.activity-page'),
    }))()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "history.back()" });
  await sleep(300);
  const liveMobileReturnDetail = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.live-split');
      const detail = document.querySelector('.live-detail');
      const feed = document.querySelector('.live-feed');
      return {
        detailOpen: split?.getAttribute('data-detail-open') || '',
        detailDisplay: detail ? getComputedStyle(detail).display : '',
        feedRows: feed?.querySelectorAll('.live-event').length || 0,
        hash: location.hash,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "history.back()" });
  await sleep(250);
  const liveMobileBack = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.live-split');
      const detail = document.querySelector('.live-detail');
      const feed = document.querySelector('.live-feed');
      return {
        detailOpen: split?.getAttribute('data-detail-open') || '',
        detailDisplay: detail ? getComputedStyle(detail).display : '',
        feedRows: feed?.querySelectorAll('.live-event').length || 0,
        hash: location.hash,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  await sleep(250);
  await waitHtml("document.querySelector('.commits-page')");
  await send("Emulation.setDeviceMetricsOverride", { width: 384, height: 854, deviceScaleFactor: 3, mobile: true });
  await sleep(120);
  await send("Runtime.evaluate", { expression: "location.hash = '#/live'" });
  await sleep(300);
  await waitHtml("document.querySelector('.live-page .live-feed .live-event')");
  await send("Runtime.evaluate", { expression: "document.querySelector('.live-feed .live-event')?.click()" });
  await sleep(180);
  await send("Emulation.setDeviceMetricsOverride", { width: 930, height: 854, deviceScaleFactor: 2, mobile: true });
  await sleep(300);
  const liveBreakpointClear = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.live-split');
      const detail = document.querySelector('.live-detail');
      return {
        detailOpen: split?.getAttribute('data-detail-open') || '',
        detailDisplay: detail ? getComputedStyle(detail).display : '',
        hash: location.hash,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
  await sleep(250);
  await send("Runtime.evaluate", { expression: "history.back()" });
  await sleep(250);
  const liveBreakpointBackToLive = (await send("Runtime.evaluate", {
    expression: `(() => ({
      hash: location.hash,
      liveVisible: !!document.querySelector('.live-page'),
    }))()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "history.back()" });
  await sleep(250);
  const liveBreakpointBackToSentinel = (await send("Runtime.evaluate", {
    expression: `(() => ({
      hash: location.hash,
      commitsVisible: !!document.querySelector('.commits-page'),
    }))()`,
    returnByValue: true,
  })).result.value || {};
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Runtime.evaluate", { expression: "location.hash = '#/settings'" });
  await sleep(250);
  await waitHtml("document.querySelector('.settings-page .settings-type')");
  await send("Runtime.evaluate", {
    expression: `(() => {
      for (const box of document.querySelectorAll('.settings-type input')) {
        if (!box.checked) box.click();
      }
    })()`,
  });
  await sleep(200);
  liveSnapshotRankFit = false;
  await send("Runtime.evaluate", { expression: "fetch('/__smoke/live-large?enabled=1').then(() => { location.hash = '#/live'; location.reload(); })", awaitPromise: true });
  await sleep(800);
  await waitHtml("document.querySelector('.live-page .live-feed .live-event')");
  await sleep(3200);
  const liveLargeBuffer = (await send("Runtime.evaluate", {
    expression: `(() => {
      const rows = Array.from(document.querySelectorAll('.live-feed .live-event'));
      const allCount = document.querySelector('.live-cat-all .live-cat-n')?.textContent?.trim() || '';
      const bufferText = Array.from(document.querySelectorAll('.live-card'))
        .find((card) => card.querySelector('.live-card-label')?.textContent?.trim() === 'Buffer')
        ?.querySelector('.live-figure')?.textContent?.replace(/\\s+/g, '') || '';
      const indexes = rows.map((row) => Number(row.getAttribute('data-feed-index'))).filter((n) => Number.isFinite(n));
      return {
        allCount,
        bufferText,
        rows: rows.length,
        firstIndex: indexes.length ? Math.min(...indexes) : null,
        lastIndex: indexes.length ? Math.max(...indexes) : null,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "delete window.__TAURI_INTERNALS__" });
  const portraitPresets = [
    { name: "phone-portrait", width: 384, height: 854, dpr: 3 },
    { name: "tablet-portrait", width: 930, height: 1240, dpr: 2 },
  ];
  const portraitPages = [
    { page: "board", hash: "#/board", selector: ".board-lanes" },
    { page: "graph", hash: "#/graph", selector: ".graph-body" },
    { page: "activity", hash: "#/activity", selector: ".activity-page" },
    { page: "items", hash: "#/items", selector: ".items-page" },
    { page: "commits", hash: "#/commits", selector: ".commits-page" },
    { page: "reviews", hash: "#/reviews", selector: ".reviews-page" },
    { page: "repo-analytics", hash: "#/repo-analytics", selector: ".repo-analytics-page" },
    { page: "settings", hash: "#/settings", selector: ".settings-page" },
    { page: "debug", hash: "#/debug", selector: ".debug-page" },
  ];
  const portraitResults = [];
  for (const preset of portraitPresets) {
    await send("Emulation.setDeviceMetricsOverride", { width: preset.width, height: preset.height, deviceScaleFactor: preset.dpr, mobile: true });
    await sleep(150);
    for (const page of portraitPages) {
      await send("Runtime.evaluate", { expression: `location.hash = ${JSON.stringify(page.hash)}` });
      await sleep(300);
      await waitHtml(`document.querySelector(${JSON.stringify(page.selector)})`);
      const result = (await send("Runtime.evaluate", {
        expression: `(() => {
          const doc = document.documentElement;
          const root = document.querySelector(${JSON.stringify(page.selector)});
          const boardSelector = document.querySelector('.board-mobile-selector');
          const cols = Array.from(document.querySelectorAll('.board-lanes .col'));
          const graphBody = document.querySelector('.graph-body');
          const graphListRect = document.querySelector('.graph-list')?.getBoundingClientRect();
          const graphCanvasRect = document.querySelector('.graph-canvas')?.getBoundingClientRect();
          const graphKindToggles = Array.from(document.querySelectorAll('.graph-list-kinds .toggle'));
          const repoTable = document.querySelector('.repo-table');
          const controls = document.querySelector('.controls');
          const filterToggle = controls?.querySelector('.filter-disclosure');
          const filterToggleRect = filterToggle?.getBoundingClientRect();
          const filterToggleSummary = filterToggle?.querySelector('.filter-summary-disclosure-summary');
          const filterGroups = controls?.querySelector('.filter-groups');
          const localFile = controls?.querySelector('.file-load');
          const localFileSummary = localFile?.querySelector('summary');
          const localFileInput = localFile?.querySelector('input[type="file"]');
          const localFileSummaryStyle = localFileSummary ? getComputedStyle(localFileSummary) : null;
          const rangeControls = document.querySelector('.time-range-controls');
          const rangeDisclosure = document.querySelector('.time-range-controls .range-disclosure');
          const rangeDateFilter = document.querySelector('.time-range-controls .date-filter');
          const commitsFilterDisclosure = document.querySelector('.commits-filter-disclosure');
          const commitsToolbar = document.querySelector('.commits-toolbar');
          const statsDisclosure = document.querySelector('.stats-disclosure');
          const statsBody = document.querySelector('.stats-body');
          const tuckedGraphLegend = document.querySelector('.stats-body .graph-legend');
          const activityHeatmap = document.querySelector('.activity-heatmap');
          const heatmapScroll = activityHeatmap?.querySelector('.hm-calendar-scroll');
          const activityList = document.querySelector('.activity-list');
          const heatmapRect = activityHeatmap?.getBoundingClientRect();
          const listRect = activityList?.getBoundingClientRect();
          const activityRows = Array.from(document.querySelectorAll('.activity-row'));
          const commitRows = Array.from(document.querySelectorAll('.commit-row'));
          const commitRefChips = Array.from(document.querySelectorAll('.commit-ref-chip'));
          const activityChips = document.querySelector('.activity-chips');
          const activityChipsStyle = activityChips ? getComputedStyle(activityChips) : null;
          const sources = document.querySelector('.app-header .sources');
          const sourceChips = Array.from(document.querySelectorAll('.app-header .source-chip'));
          const sourceChipTops = sourceChips.map((chip) => Math.round(chip.getBoundingClientRect().top));
          const sourcesRect = sources?.getBoundingClientRect();
          const pageName = ${JSON.stringify(page.page)};
          const primarySurface = pageName === 'activity'
            ? document.querySelector('.activity-list')
            : pageName === 'items'
              ? document.querySelector('.items-list')
            : pageName === 'commits'
              ? document.querySelector('.commit-list')
              : pageName === 'board'
                ? document.querySelector('.board-lanes')
                : pageName === 'graph'
                  ? document.querySelector('.graph-list')
                  : pageName === 'repo-analytics'
                    ? document.querySelector('.repo-table-wrap')
                    : pageName === 'reviews'
                      ? document.querySelector('.reviews-page .live-feed')
                    : null;
          const primarySurfaceRect = primarySurface?.getBoundingClientRect();
          const heatmapMaxScroll = heatmapScroll ? Math.max(0, heatmapScroll.scrollWidth - heatmapScroll.clientWidth) : 0;
          return {
            ready: !!root,
            overflow: Math.max(0, doc.scrollWidth - doc.clientWidth),
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            dpr: window.devicePixelRatio,
            primarySurfaceTop: primarySurfaceRect ? Math.round(primarySurfaceRect.top) : 0,
            boardSelectorVisible: !!boardSelector && getComputedStyle(boardSelector).display !== 'none',
            visibleBoardColumns: cols.filter((el) => getComputedStyle(el).display !== 'none').length,
            graphStacked: !!(graphListRect && graphCanvasRect)
              ? graphCanvasRect.top > graphListRect.bottom - 2
              : !graphBody || getComputedStyle(graphBody).flexDirection === 'column',
            // The narrow-viewport List/Graph segmented toggle and which single
            // coupled pane it currently shows (default: the list, canvas absent).
            graphViewTogglePresent: !!document.querySelector('.graph-view-toggle'),
            graphViewActiveTab: (document.querySelector('.graph-view-toggle [role="tab"][aria-selected="true"]')?.textContent || '').trim() || null,
            graphCanvasPresent: !!document.querySelector('.graph-canvas'),
            graphListPresent: !!document.querySelector('.graph-list'),
            graphKindToggleCount: graphKindToggles.length,
            graphKindToggleMaxHeight: Math.max(0, ...graphKindToggles.map((el) => Math.round(el.getBoundingClientRect().height))),
            graphKindToggleMaxWidth: Math.max(0, ...graphKindToggles.map((el) => Math.round(el.getBoundingClientRect().width))),
            repoCompact: !repoTable || getComputedStyle(repoTable).display === 'block',
            filterButtonVisible: !controls || (!!filterToggle && getComputedStyle(filterToggle).display !== 'none'),
            filterGroupsCollapsed: !controls || (!!filterGroups && getComputedStyle(filterGroups).display === 'none'),
            // The facet disclosure sits in the shared compact mobile toolbar:
            // same summary chrome, but no longer a full-width row.
            filterDisclosureCompact: !controls || (!!filterToggle
              && filterToggle.classList.contains('filter-summary-disclosure')
              && !!filterToggleSummary
              && (filterToggleRect?.width ?? 0) >= 70
              && (filterToggleRect?.width ?? 0) <= window.innerWidth * ${page.page === "graph" ? 0.7 : 0.45}),
            // The local-file contract loader is a desktop dev affordance; on a
            // phone it is hidden entirely so it doesn't spend a row.
            fileLoadHidden: !controls || !localFile || getComputedStyle(localFile).display === 'none',
            rangeControlsVisible: !rangeControls || getComputedStyle(rangeControls).display !== 'none',
            rangeDisclosureVisible: !!rangeDisclosure && getComputedStyle(rangeDisclosure).display !== 'none',
            rangeFieldsCollapsed: !rangeDateFilter || getComputedStyle(rangeDateFilter).display === 'none',
            commitsFilterDisclosureVisible: !!commitsFilterDisclosure && getComputedStyle(commitsFilterDisclosure).display !== 'none',
            commitsToolbarCollapsed: !commitsToolbar || getComputedStyle(commitsToolbar).display === 'none',
            // The read-only stat summary collapses behind a 'stats · …' disclosure on
            // narrow so the data shows first; the graph legend rides inside it.
            statsDisclosureVisible: !!statsDisclosure && getComputedStyle(statsDisclosure).display !== 'none',
            statsBodyCollapsed: !!statsBody && getComputedStyle(statsBody).display === 'none',
            graphLegendTucked: !!tuckedGraphLegend,
            activityHeatmapAboveFeed: !activityHeatmap || !activityList || (heatmapRect?.top ?? 0) <= (listRect?.top ?? 0),
            activityHeatmapScrolledToLatest: !heatmapScroll || heatmapMaxScroll === 0 || Math.abs(heatmapMaxScroll - heatmapScroll.scrollLeft) <= 2,
            activityListHeight: activityList ? Math.round(activityList.getBoundingClientRect().height) : 0,
            activityListBottomGap: activityList
              ? Math.round(window.innerHeight - activityList.getBoundingClientRect().bottom)
              : null,
            // The narrow-viewport Feed/Overview segmented toggle and which single
            // pane it currently shows (default: the records feed, heatmap absent).
            activityViewTogglePresent: !!document.querySelector('.activity-view-toggle'),
            activityViewActiveTab: (document.querySelector('.activity-view-toggle [role="tab"][aria-selected="true"]')?.textContent || '').trim() || null,
            activityHeatmapPresent: !!activityHeatmap,
            activityListPresent: !!activityList,
            activityChipsWrap: !activityChips || (activityChipsStyle?.whiteSpace === 'normal' && activityChipsStyle?.flexWrap === 'wrap'),
            activityRowsNotClipped: activityRows.every((row) => row.scrollHeight <= row.clientHeight + 1),
            commitRowsWithinSlot: commitRows.every((row) => {
              const body = row.querySelector('.commit-row-body');
              if (!body) return true;
              return Math.round(body.getBoundingClientRect().height) <= Math.round(row.getBoundingClientRect().height) + 1;
            }),
            commitRefChipsSingleLine: commitRefChips.every((chip) => Math.round(chip.getBoundingClientRect().height) <= 24),
            commitRowCount: commitRows.length,
            commitMaxBodyHeight: Math.max(0, ...commitRows.map((row) => { const b = row.querySelector('.commit-row-body'); return b ? Math.round(b.getBoundingClientRect().height) : 0; })),
            commitMinSlotHeight: commitRows.length ? Math.min(...commitRows.map((row) => Math.round(row.getBoundingClientRect().height))) : 0,
            headerSourcesCount: sourceChips.length,
            headerHeight: Math.round(document.querySelector('.app-header')?.getBoundingClientRect().height || 0),
            headerSyncToggle: !!document.querySelector('.app-header .sync-popover-toggle'),
            headerSourcesHeight: Math.round(sourcesRect?.height || 0),
            headerSourcesOneLine: sourceChipTops.length > 0 && new Set(sourceChipTops).size === 1,
            headerSourceChipFlexGrow: sourceChips[0] ? getComputedStyle(sourceChips[0]).flexGrow : null,
          };
        })()`,
        returnByValue: true,
      })).result.value || {};
      portraitResults.push({ preset: preset.name, page: page.page, ...result });
    }
  }
  await send("Emulation.setDeviceMetricsOverride", { width: 384, height: 854, deviceScaleFactor: 3, mobile: true });
  await sleep(150);
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity?kind=commit'" });
  await sleep(300);
  await waitHtml("document.querySelector('.activity-page')");
  const phoneActiveFilterDisclosureBefore = (await send("Runtime.evaluate", {
    expression: `(() => {
      const controls = document.querySelector('.controls');
      const button = controls?.querySelector('.filter-disclosure');
      const groups = controls?.querySelector('.filter-groups');
      const activeChip = groups?.querySelector('.toggle.toggle-on');
      const primarySurface = document.querySelector('.activity-list');
      const primaryRect = primarySurface?.getBoundingClientRect();
      return {
        hasButton: !!button,
        buttonVisible: !!button && getComputedStyle(button).display !== 'none',
        buttonText: button?.textContent?.trim() || '',
        groupsHidden: !!groups && getComputedStyle(groups).display === 'none',
        rangeVisible: !!document.querySelector('.time-range-controls') && getComputedStyle(document.querySelector('.time-range-controls')).display !== 'none',
        activeChipText: activeChip?.textContent?.trim() || null,
        primaryTopBefore: Math.round(primaryRect?.top || 0),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelector('.controls .search-disclosure')?.focus(); document.querySelector('.controls .search-disclosure')?.click();" });
  await sleep(150);
  const phoneSearchDisclosure = (await send("Runtime.evaluate", {
    expression: `(() => {
      const sheet = document.querySelector('.mobile-control-sheet[data-panel="search"]');
      const input = sheet?.querySelector('.mobile-control-search');
      const sheetTitle = sheet?.querySelector('.mobile-control-sheet-title');
      const sheetRect = sheet?.getBoundingClientRect();
      const inputRect = input?.getBoundingClientRect();
      const primarySurface = document.querySelector('.activity-list');
      const primaryRect = primarySurface?.getBoundingClientRect();
      return {
        sheetVisible: !!sheet && getComputedStyle(sheet).display !== 'none',
        sheetTitle: sheetTitle?.textContent?.trim() || null,
        inputVisible: !!input && getComputedStyle(input).display !== 'none',
        inputHeight: Math.round(inputRect?.height || 0),
        inputWidth: Math.round(inputRect?.width || 0),
        sheetHeight: Math.round(sheetRect?.height || 0),
        primaryTopDuring: Math.round(primaryRect?.top || 0),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelector('.mobile-control-search')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))" });
  await waitValue("!document.querySelector('#mobile-search-panel') && document.activeElement === document.querySelector('.search-disclosure') ? true : null");
  await send("Runtime.evaluate", {
    expression: "document.querySelector('.controls .search-disclosure')?.click(); document.querySelector('.controls .filter-disclosure')?.click();",
  });
  await sleep(150);
  const phoneActiveFilterDisclosureAfter = (await send("Runtime.evaluate", {
    expression: `(() => {
      const groups = Array.from(document.querySelectorAll('.controls .filter-groups'))
        .find((candidate) => getComputedStyle(candidate).display !== 'none');
      const activeChip = groups?.querySelector('.toggle.toggle-on');
      const search = document.querySelector('.controls .search');
      const rangeDisclosure = document.querySelector('.time-range-controls .range-disclosure');
      const sheet = document.querySelector('.mobile-control-sheet');
      const sheets = Array.from(document.querySelectorAll('.mobile-control-sheet'));
      const primarySurface = document.querySelector('.activity-list');
      const sheetTitle = sheet?.querySelector('.mobile-control-sheet-title');
      const rangeRect = rangeDisclosure?.getBoundingClientRect();
      const primaryRect = primarySurface?.getBoundingClientRect();
      return {
        groupsVisible: !!groups && getComputedStyle(groups).display !== 'none',
        activeChipVisible: !!activeChip && getComputedStyle(activeChip).display !== 'none',
        searchVisible: !!search && getComputedStyle(search).display !== 'none',
        rangeDisclosureHeight: Math.round(rangeRect?.height || 0),
        sheetVisible: !!sheet && getComputedStyle(sheet).display !== 'none',
        sheetCount: sheets.length,
        sheetTitle: sheetTitle?.textContent?.trim() || null,
        primaryTopAfter: Math.round(primaryRect?.top || 0),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  const phoneActiveFilterDisclosure = {
    ...phoneActiveFilterDisclosureBefore,
    ...phoneActiveFilterDisclosureAfter,
  };
  await send("Runtime.evaluate", { expression: "document.querySelector('.mobile-control-backdrop')?.click()" });
  await sleep(100);
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  await sleep(300);
  await waitHtml("document.querySelector('.commits-page .commit-list')");
  const phoneCommitsFilterDisclosureBefore = (await send("Runtime.evaluate", {
    expression: `(() => {
      const button = document.querySelector('.commits-filter-disclosure');
      const toolbar = document.querySelector('.commits-toolbar-inline');
      const primarySurface = document.querySelector('.commit-list');
      const primaryRect = primarySurface?.getBoundingClientRect();
      return {
        hasButton: !!button,
        buttonVisible: !!button && getComputedStyle(button).display !== 'none',
        toolbarHidden: !toolbar || getComputedStyle(toolbar).display === 'none',
        primaryTopBefore: Math.round(primaryRect?.top || 0),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelector('.commits-filter-disclosure')?.click()" });
  await sleep(150);
  const phoneCommitsFilterDisclosureAfter = (await send("Runtime.evaluate", {
    expression: `(() => {
      const sheet = document.querySelector('.mobile-control-sheet[data-panel="commits-filters"]');
      const sheets = Array.from(document.querySelectorAll('.mobile-control-sheet'));
      const sheetTitle = sheet?.querySelector('.mobile-control-sheet-title');
      const repoInput = sheet?.querySelector('.commits-filter input.search');
      const branchSelect = sheet?.querySelector('.commit-branch-select select');
      const repoOptions = sheet?.querySelectorAll('.commit-filter-option[data-kind="repo"]').length || 0;
      const branchOptions = sheet?.querySelectorAll('.commit-filter-option[data-kind="branch"]').length || 0;
      const activeTab = sheet?.querySelector('.commit-filter-sheet-tab[aria-selected="true"]');
      const primarySurface = document.querySelector('.commit-list');
      const primaryRect = primarySurface?.getBoundingClientRect();
      const sheetRect = sheet?.getBoundingClientRect();
      const visibleRepoOptions = sheet && sheetRect ? Array.from(sheet.querySelectorAll('.commit-filter-option[data-kind="repo"]'))
        .filter((el) => {
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return style.display !== 'none' && rect.height >= 30 && rect.bottom > sheetRect.top && rect.top < sheetRect.bottom;
        }).length : 0;
      const visibleBranchOptions = sheet && sheetRect ? Array.from(sheet.querySelectorAll('.commit-filter-option[data-kind="branch"]'))
        .filter((el) => {
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return style.display !== 'none' && rect.height >= 30 && rect.bottom > sheetRect.top && rect.top < sheetRect.bottom;
        }).length : 0;
      return {
        sheetVisible: !!sheet && getComputedStyle(sheet).display !== 'none',
        sheetCount: sheets.length,
        sheetTitle: sheetTitle?.textContent?.trim() || null,
        activeTab: activeTab?.textContent?.trim() || null,
        tabCount: sheet?.querySelectorAll('.commit-filter-sheet-tab').length || 0,
        repoInputVisible: !!repoInput && getComputedStyle(repoInput).display !== 'none',
        repoInputFocused: !!repoInput && document.activeElement === repoInput,
        branchSelectVisible: !!branchSelect && getComputedStyle(branchSelect).display !== 'none',
        repoOptions,
        branchOptions,
        visibleRepoOptions,
        visibleBranchOptions,
        sheetHeight: Math.round(sheetRect?.height || 0),
        viewportHeight: window.innerHeight,
        primaryTopAfter: Math.round(primaryRect?.top || 0),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", {
    expression: `(() => {
      const tab = Array.from(document.querySelectorAll('.mobile-control-sheet[data-panel="commits-filters"] .commit-filter-sheet-tab'))
        .find((el) => el.textContent?.trim() === 'Branch');
      tab?.click();
    })()`,
  });
  await sleep(120);
  const phoneCommitsBranchTab = (await send("Runtime.evaluate", {
    expression: `(() => {
      const sheet = document.querySelector('.mobile-control-sheet[data-panel="commits-filters"]');
      const sheetRect = sheet?.getBoundingClientRect();
      const visibleBranchOptions = sheet && sheetRect ? Array.from(sheet.querySelectorAll('.commit-filter-option[data-kind="branch"]'))
        .filter((el) => {
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return style.display !== 'none' && rect.height >= 30 && rect.bottom > sheetRect.top && rect.top < sheetRect.bottom;
        }).length : 0;
      return {
        activeTab: sheet?.querySelector('.commit-filter-sheet-tab[aria-selected="true"]')?.textContent?.trim() || null,
        visibleBranchOptions,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", {
    expression: `(() => {
      const tab = Array.from(document.querySelectorAll('.mobile-control-sheet[data-panel="commits-filters"] .commit-filter-sheet-tab'))
        .find((el) => el.textContent?.trim() === 'Repo');
      tab?.click();
    })()`,
  });
  await sleep(120);
  await send("Runtime.evaluate", {
    expression: `(() => {
      const sheet = document.querySelector('.mobile-control-sheet[data-panel="commits-filters"]');
      const sheetRect = sheet?.getBoundingClientRect();
      const option = sheet && sheetRect ? Array.from(sheet.querySelectorAll('.commit-filter-option[data-kind="repo"]'))
        .find((el) => {
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return style.display !== 'none' && rect.height >= 30 && rect.bottom > sheetRect.top && rect.top < sheetRect.bottom;
        }) : null;
      option?.click();
    })()`,
  });
  await sleep(150);
  const phoneCommitsRepoPick = (await send("Runtime.evaluate", {
    expression: `(() => ({
      hash: location.hash,
      summary: document.querySelector('.commits-filter-disclosure .filter-summary-disclosure-summary')?.textContent?.trim() || null,
      selectedRepoRows: document.querySelectorAll('.mobile-control-sheet[data-panel="commits-filters"] .commit-filter-option[data-kind="repo"].is-selected').length,
    }))()`,
    returnByValue: true,
  })).result.value || {};
  const phoneCommitsFilterDisclosure = {
    ...phoneCommitsFilterDisclosureBefore,
    ...phoneCommitsFilterDisclosureAfter,
    branchTabActive: phoneCommitsBranchTab.activeTab || null,
    branchTabVisibleBranchOptions: phoneCommitsBranchTab.visibleBranchOptions || 0,
    repoPickHashHasRepo: /[?&]repo=/.test(phoneCommitsRepoPick.hash || ""),
    repoPickSelectedRows: phoneCommitsRepoPick.selectedRepoRows || 0,
    repoPickSummary: phoneCommitsRepoPick.summary || null,
  };
  await send("Runtime.evaluate", { expression: "document.querySelector('.mobile-control-backdrop')?.click(); location.hash = '#/activity?kind=commit'" });
  await sleep(300);
  await waitHtml("document.querySelector('.activity-page')");
  // Flip the mobile toggle to Overview and confirm the single visible pane swaps
  // from the feed to the rhythm heatmap (which now only mounts in this view) and
  // that it still opens scrolled to the latest dates.
  await send("Runtime.evaluate", {
    expression: `(() => {
      const tab = Array.from(document.querySelectorAll('.activity-view-tab')).find((b) => b.textContent.trim() === 'Overview');
      tab?.click();
    })()`,
  });
  await sleep(300);
  await waitHtml("document.querySelector('.activity-heatmap')");
  const phoneActivityOverview = (await send("Runtime.evaluate", {
    expression: `(() => {
      const active = document.querySelector('.activity-view-toggle [role="tab"][aria-selected="true"]');
      const heatmap = document.querySelector('.activity-heatmap');
      const heatmapScroll = heatmap?.querySelector('.hm-calendar-scroll');
      const list = document.querySelector('.activity-list');
      const maxScroll = heatmapScroll ? Math.max(0, heatmapScroll.scrollWidth - heatmapScroll.clientWidth) : 0;
      return {
        activeTab: (active?.textContent || '').trim() || null,
        heatmapPresent: !!heatmap,
        listPresent: !!list,
        heatmapScrolledToLatest: !heatmapScroll || maxScroll === 0 || Math.abs(maxScroll - heatmapScroll.scrollLeft) <= 2,
        hashHasOverview: /[?&]tab=overview/.test(location.hash),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // Graph page on a phone: the List/Graph toggle shows one coupled pane at a
  // time, defaulting to the list. Confirm switching to Graph swaps in the canvas
  // (and drops the list), then that focusing an item from the list shows its
  // related items WITHOUT leaving the list (Option A — the canvas stays opt-in).
  await send("Runtime.evaluate", { expression: "location.hash = '#/graph'" });
  await sleep(300);
  await waitHtml("document.querySelector('.graph-view-toggle')");
  await send("Runtime.evaluate", {
    expression: `(() => {
      const tab = Array.from(document.querySelectorAll('.graph-view-tab')).find((b) => b.textContent.trim() === 'Graph');
      tab?.click();
    })()`,
  });
  await sleep(300);
  await waitHtml("document.querySelector('.graph-canvas')");
  const phoneGraphCanvas = (await send("Runtime.evaluate", {
    expression: `(() => {
      const active = document.querySelector('.graph-view-toggle [role="tab"][aria-selected="true"]');
      return {
        activeTab: (active?.textContent || '').trim() || null,
        canvasPresent: !!document.querySelector('.graph-canvas'),
        listPresent: !!document.querySelector('.graph-list'),
        hashHasGraph: /[?&]tab=graph/.test(location.hash),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", {
    expression: `(() => {
      const tab = Array.from(document.querySelectorAll('.graph-view-tab')).find((b) => b.textContent.trim() === 'List');
      tab?.click();
    })()`,
  });
  await sleep(200);
  await waitHtml("document.querySelector('.graph-list-card')");
  await send("Runtime.evaluate", { expression: "document.querySelector('.graph-list-card')?.click()" });
  await sleep(300);
  const phoneGraphFocusInList = (await send("Runtime.evaluate", {
    expression: `(() => {
      const active = document.querySelector('.graph-view-toggle [role="tab"][aria-selected="true"]');
      return {
        activeTab: (active?.textContent || '').trim() || null,
        inFocusView: !!document.querySelector('.graph-list-back'),
        relatedShown: !!document.querySelector('.glc-rel-type'),
        listPresent: !!document.querySelector('.graph-list'),
        canvasPresent: !!document.querySelector('.graph-canvas'),
        hashHasFocus: /[?&]focus=/.test(location.hash),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "location.hash = '#/repo-analytics'" });
  await sleep(300);
  await waitHtml("document.querySelector('.repo-analytics-page')");
  const phoneRepoAnalyticsLayout = (await send("Runtime.evaluate", {
    expression: `(() => {
      const row = document.querySelector('.repo-table tbody tr');
      const style = row ? getComputedStyle(row) : null;
      const columns = (style?.gridTemplateColumns || '').split(' ').filter(Boolean);
      const primary = Array.from(row?.querySelectorAll('.repo-metric-primary') || []);
      const secondary = Array.from(row?.querySelectorAll('.repo-metric-secondary') || []);
      const trendHeight = Math.round(row?.querySelector('.repo-trend-cell')?.getBoundingClientRect().height || 0);
      const qualityCell = row?.querySelector('.repo-quality-cell');
      const firstPrimaryTops = primary.slice(0, 4).map((cell) => Math.round(cell.getBoundingClientRect().top));
      const secondaryWidths = secondary.map((cell) => Math.round(cell.getBoundingClientRect().width));
      const primaryCentered = primary.length >= 4 && primary.every((cell) => {
        const s = getComputedStyle(cell);
        return s.alignItems === 'center' && s.justifyContent === 'center' && s.textAlign === 'center';
      });
      const secondaryGrouped = secondary.length === 6 && secondary.every((cell) => {
        const s = getComputedStyle(cell);
        return s.justifyContent === 'center' && s.textAlign === 'center';
      });
      return {
        found: !!row,
        gridColumns: columns.length,
        rowHeight: Math.round(row?.getBoundingClientRect().height || 0),
        primaryCount: primary.length,
        secondaryCount: secondary.length,
        primarySameRow: firstPrimaryTops.length === 4 && new Set(firstPrimaryTops).size === 1,
        primaryCentered,
        secondaryCompact: secondary.length === 6 && secondary.every((cell) => cell.getBoundingClientRect().height <= 38),
        secondaryReadable: secondaryWidths.length === 6 && Math.min(...secondaryWidths) >= 84,
        secondaryTight: secondaryWidths.length === 6 && Math.max(...secondaryWidths) <= 108,
        secondaryMinWidth: secondaryWidths.length ? Math.min(...secondaryWidths) : 0,
        secondaryMaxWidth: secondaryWidths.length ? Math.max(...secondaryWidths) : 0,
        secondaryGrouped,
        trendReadable: trendHeight >= 36 && trendHeight <= 48,
        trendHeight,
        actorsCompact: !row?.querySelector('.repo-actors-cell') || row.querySelector('.repo-actors-cell').getBoundingClientRect().height <= 42,
        qualityInHeader: !!row?.querySelector('.repo-mobile-quality .badge'),
        qualityCellHidden: !qualityCell || getComputedStyle(qualityCell).display === 'none',
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // The range collapses by default on a phone now, so expand it before measuring
  // the date-input row layout (it is hidden while collapsed).
  await send("Runtime.evaluate", {
    expression: "(() => { const d = document.querySelector('.time-range-controls .range-disclosure'); if (d && getComputedStyle(d).display !== 'none' && d.getAttribute('aria-expanded') !== 'true') { d.click(); return 'expanded'; } return 'already-visible'; })()",
  });
  await sleep(150);
  const phoneRangeLayout = (await send("Runtime.evaluate", {
    expression: `(() => {
      const controls = document.querySelector('.time-range-controls');
      const labels = Array.from(controls?.querySelectorAll('.date-filter') || [])
        .filter((label) => getComputedStyle(label).display !== 'none');
      const container = document.querySelector('.mobile-control-sheet[data-panel="range"] .time-range-sheet-body') || controls;
      const wraps = labels.map((label) => label.querySelector('.date-input-wrap'));
      const controlRect = container?.getBoundingClientRect();
      const labelRects = labels.map((label) => label.getBoundingClientRect());
      const wrapRects = wraps.map((wrap) => wrap?.getBoundingClientRect());
      return {
        found: labels.length === 2 && wraps.length === 2,
        controlWidth: Math.round(controlRect?.width || 0),
        labelWidths: labelRects.map((rect) => Math.round(rect.width)),
        wrapWidths: wrapRects.map((rect) => Math.round(rect?.width || 0)),
        labelLefts: labelRects.map((rect) => Math.round(rect.left)),
        sameWrapWidth: wrapRects.length === 2 && Math.abs((wrapRects[0]?.width || 0) - (wrapRects[1]?.width || 0)) <= 1,
        fullWidthRows: labelRects.length === 2 && labelRects.every((rect) => controlRect && rect.width >= controlRect.width - 2),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // --- Wide-viewport fill --------------------------------------------------
  // The shell is full-bleed (.app-wide sets `max-width: none`), so any page that
  // keeps a width cap of its own visibly tears away from the header and the tab
  // strip above it and strands a dead gutter down the right edge. Each primary
  // surface must therefore track the shell's content box.
  //
  // Two boxes are measured per page because they are SIBLINGS, not nested: the
  // shared facet row (.view-chrome[data-page=...]) and the page <main> each used
  // to carry their own cap, and capping only one of them still tears the layout.
  // The facet row is `optional` on Live alone, which takes its own early return
  // in App and renders no shared chrome; every other box must be present, so a
  // selector that stops matching fails rather than quietly measuring nothing.
  //
  // The viewports are the displays this board is actually driven on — a 16"
  // MacBook Pro at default scaling, a 1080p panel (also 4K at 200%), 4K at 150%,
  // and 4K at 100%. A 14" MacBook Pro (1512px) is deliberately absent: it sits
  // below every cap this probe exists to catch, so it could never fail.
  const wideFillViewports = [
    { name: "mbp16", width: 1728, height: 1010 },
    { name: "fhd", width: 1920, height: 1080 },
    { name: "qhd", width: 2560, height: 1440 },
    { name: "uhd", width: 3840, height: 2160 },
  ];
  const wideFillPages = [
    { page: "live", hash: "#/live", ready: ".live-page", selectors: ['.view-chrome[data-page="live"]', ".live-page"], optional: ['.view-chrome[data-page="live"]'] },
    { page: "items", hash: "#/items", ready: ".items-page", selectors: ['.view-chrome[data-page="items"]', ".items-page"] },
    { page: "graph", hash: "#/graph", ready: ".graph-page", selectors: ['.view-chrome[data-page="graph"]', ".graph-page"] },
    { page: "reviews", hash: "#/reviews", ready: ".reviews-page", selectors: ['.view-chrome[data-page="reviews"]', ".reviews-page"] },
  ];
  const wideFillResults = [];
  for (const vp of wideFillViewports) {
    await send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false });
    await sleep(150);
    for (const page of wideFillPages) {
      await send("Runtime.evaluate", { expression: `location.hash = ${JSON.stringify(page.hash)}` });
      await sleep(300);
      await waitHtml(`document.querySelector(${JSON.stringify(page.ready)})`);
      for (const selector of page.selectors) {
        const r = (await send("Runtime.evaluate", {
          expression: `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            const shell = document.querySelector('.app-wide');
            if (!el || !shell) return { found: false };
            const style = getComputedStyle(shell);
            // The shell's own horizontal padding is legitimate gutter (it folds in
            // the Android safe-area insets); anything beyond it is a stray cap.
            const available = Math.round(
              shell.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
            );
            const used = Math.round(el.getBoundingClientRect().width);
            return { found: true, available, used, shortfall: available - used };
          })()`,
          returnByValue: true,
        })).result.value || { found: false };
        if (!r.found && page.optional?.includes(selector)) continue;
        wideFillResults.push({ viewport: vp.name, vw: vp.width, page: page.page, selector, ...r });
      }
    }
  }
  // 2px of slack covers sub-pixel rounding only. A surviving cap is never that
  // subtle: on a 1080p panel it reads as 1880 - 40 - 1580 = 300px of shortfall.
  const wideFillShort = wideFillResults.filter((r) => !r.found || r.shortfall > 2);
  // Guard the guard: every viewport must have contributed a measurement for every
  // page, so a renamed selector cannot turn this probe into a vacuous pass.
  const wideFillExpected = wideFillViewports.length * wideFillPages.length;
  const wideFillCovered = new Set(wideFillResults.map((r) => `${r.viewport}:${r.page}`)).size;

  // --- Commits / Activity side rails --------------------------------------
  // The two pages that idle width used to strand. Commits now pairs a
  // measure-capped list with a digest rail; Activity gains a third column from
  // the pane tiers (COMMITS_STACK_MIN_WIDTH_PX). Both are asserted at a viewport where they must
  // appear AND at one where they must not, so "the rail renders" cannot pass by
  // rendering everywhere and breaking the narrow tiers.
  //
  // The plain digest -- day bars, hour strip, bar charts grown to the pane --
  // is what the three-column layout draws below the laptop tier
  // (COMMITS_STACK_MIN_WIDTH_PX), so this probe sits at 1360px, inside it.
  await send("Emulation.setDeviceMetricsOverride", { width: 1360, height: 1080, deviceScaleFactor: 1, mobile: false });
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  await sleep(400);
  await waitHtml("document.querySelector('.commits-page')");
  const commitsRailWide = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.commits-split');
      const list = document.querySelector('.commit-list');
      const overview = document.querySelector('.commits-overview');
      const rail = document.querySelector('.commits-rail');
      if (!split || !list || !rail || !overview) return { found: false, hasSplit: !!split, hasList: !!list, hasRail: !!rail, hasOverview: !!overview };
      const listRect = list.getBoundingClientRect();
      const overviewRect = overview.getBoundingClientRect();
      const railRect = rail.getBoundingClientRect();
      // Both supporting columns together carry the digest the rail alone used to.
      const blocks = [...document.querySelectorAll('.commits-overview .rail-block-title, .commits-rail .rail-block-title')]
        .map((el) => (el.textContent || '').trim());
      return {
        found: true,
        listWidth: Math.round(listRect.width),
        overviewWidth: Math.round(overviewRect.width),
        railWidth: Math.round(railRect.width),
        blocks,
        // Three columns in order, none under another.
        sideBySide: overviewRect.left >= listRect.right - 2 && railRect.left >= overviewRect.right - 2,
        // ...and the three TRACKS must span their container. justify-content
        // aligns tracks inside a grid that is already full width, so the
        // container's own box cannot show this: when the column ceilings cannot
        // reach the content box, the leftover becomes side gutters and the list
        // and rail sit visibly inset from the full-bleed chrome above them.
        gutterLeft: Math.round(listRect.left - split.getBoundingClientRect().left),
        gutterRight: Math.round(split.getBoundingClientRect().right - railRect.right),
        // Every block in the overview column carries the same panel chrome as
        // the rail beside it. The head and summary tiles once rendered as bare
        // children of the column, so they floated on the page background while
        // every neighbour had a card.
        overviewBlocks: overview.children.length,
        overviewCards: overview.querySelectorAll(':scope > .rail-block').length,
        dayBars: overview.querySelectorAll('.rail-daybar').length,
        // The strip used to be bars with no axis at all: no dates under them and
        // no scale beside them, so it could only be read by hovering each one.
        dayAxis: [...overview.querySelectorAll('.rail-days-axis span')].map((el) => (el.textContent || '').trim()),
        dayPeak: (overview.querySelector('.rail-block:has(.rail-daybars) .rail-block-meta')?.textContent || '').trim(),
        // The calendar opens pinned to its latest week, and at this width the
        // track is narrower than the grid, so everything left of the visible
        // columns is scrolled away -- including the first half of the legend,
        // which read "More" with no "Less" and no ramp before it.
        rhythmLegendClipPx: (() => {
          const scroll = overview.querySelector('.hm-calendar-scroll');
          const first = scroll?.querySelector('.hm-legend > span');
          if (!scroll || !first) return null;
          return Math.round(scroll.getBoundingClientRect().left - first.getBoundingClientRect().left);
        })(),
        // A text label under a vertical bar. The footer slot is 24px wide because
        // it was built for an avatar, so a bare word wrapped inside it mid-word:
        // "chore" read "chor / e" and "committed" was cut to "com / mi...".
        // Measured on short single tokens, which have no legitimate break.
        brokenNames: [...rail.querySelectorAll('.live-rank-footer > .live-rank-name')]
          .filter((el) => /^[a-z0-9]{1,9}$/i.test((el.textContent || '').trim()))
          .filter((el) => el.getBoundingClientRect().height > parseFloat(getComputedStyle(el).fontSize) * 1.6 || el.scrollWidth > el.clientWidth + 1)
          .map((el) => (el.textContent || '').trim()),
        shortNames: [...rail.querySelectorAll('.live-rank-footer > .live-rank-name')].filter((el) => /^[a-z0-9]{1,9}$/i.test((el.textContent || '').trim())).length,
        hourBars: overview.querySelectorAll('.rail-hourbar').length,
        summaryTiles: overview.querySelectorAll('.hm-summary > div').length,
        // The trailing-12-month commit calendar. Unlike every other block in
        // this column it charts the whole history, so it is the one that proves
        // activity_daily reached the page rather than only the windowed feed.
        rhythmCells: overview.querySelectorAll('.hm-calendar .hm-cell:not(.hm-cell-empty)').length,
        // ...and they must have SIZE. The sizing tokens (--hm-cell and friends)
        // were declared on .activity-heatmap, so the same shared calendar drew
        // here as a grid of zero-width boxes: every cell present, the whole
        // figure invisible. A node count could never see that.
        rhythmCellPx: (() => {
          const cell = overview.querySelector('.hm-calendar .hm-cell:not(.hm-cell-empty)');
          if (!cell) return null;
          const r = cell.getBoundingClientRect();
          return { w: Math.round(r.width), h: Math.round(r.height) };
        })(),
        // The months row places each label at a multiple of --hm-step; with the
        // token unset they all collapse onto the same left edge.
        rhythmMonthSpread: (() => {
          const labels = [...overview.querySelectorAll('.hm-calendar .hm-months > span')];
          if (labels.length < 2) return null;
          const lefts = labels.map((el) => Math.round(el.getBoundingClientRect().left));
          return Math.max(...lefts) - Math.min(...lefts);
        })(),
        // Reading order of the column: the range summary, then the trailing-year
        // rhythm that gives it scale, then the two range-shaped strips.
        overviewOrder: [...overview.querySelectorAll(':scope > .rail-block')].map((block) => {
          const title = block.querySelector('.rail-block-title');
          return title ? (title.textContent || '').trim() : (block.querySelector('.hm-overview-head h3')?.textContent || '').trim();
        }),
        // The two gaps a READER sees between the three columns. Measured from the
        // painted card edges, not the track edges: the list is a scroller with a
        // reserved scrollbar gutter, so its own box runs past the last pixel it
        // paints and the two gaps look unequal even though one grid gap made both.
        paneGaps: (() => {
          const card = list.querySelector('.commit-row');
          if (!card) return null;
          const cardRect = card.getBoundingClientRect();
          return {
            left: Math.round(overviewRect.left - cardRect.right),
            right: Math.round(railRect.left - overviewRect.right),
            token: Math.round(parseFloat(getComputedStyle(split).getPropertyValue('--pane-gap')) || 0),
            gutterPx: Math.round(list.offsetWidth - list.clientWidth),
          };
        })(),
        // The property that matters is that the calendar OPENS on the latest
        // week, not that scrollLeft equals the maximum to the pixel. The grid
        // settles a few px wider after the initial pin (the month labels lay
        // out), and chasing that exactly buys nothing a reader can see — one
        // column is ~11px plus a 3px gap, so "within a column of the end" is
        // the real invariant: the most recent week is on screen.
        // No scrollbar in EITHER direction on the calendar. It is a figure inside a
        // card, not a pane: a bar along its bottom edge reads as part of the
        // chart, and overflow-x auto silently made the other axis scrollable
        // too, so a reserved vertical gutter sat down its right edge as well.
        // Both are measured as layout space taken, since an auto-hiding bar is
        // still occupying room (and still appears while scrolling).
        rhythmScrollChrome: (() => {
          const scroll = overview.querySelector('.hm-calendar-scroll');
          if (!scroll) return null;
          return {
            vertical: Math.round(scroll.offsetWidth - scroll.clientWidth),
            horizontal: Math.round(scroll.offsetHeight - scroll.clientHeight),
            // ...and it must still SCROLL: hiding the bar must not mean clipping
            // the year into whatever fits.
            scrollable: scroll.scrollWidth > scroll.clientWidth,
          };
        })(),
        rhythmLatestVisible: (() => {
          const scroll = overview.querySelector('.hm-calendar-scroll');
          if (!scroll) return null;
          const max = scroll.scrollWidth - scroll.clientWidth;
          return max === 0 || max - scroll.scrollLeft <= 16;
        })(),
        // The commit card at the width the list actually gets. The row HEIGHT is
        // chosen from the container (clientWidth <= 760 reserves the tall slot)
        // while the layout that fills it was keyed on the VIEWPORT, so a ~730px
        // column inside a 1880px window reserved the tall card and then drew the
        // one-line desktop meta in it: ~54px of dead space per card, with the
        // repo path, the relative time and the branch chip all ellipsized above
        // it. Measured as the space left over and the count of facts clipped.
        commitCard: (() => {
          // EVERY visible row, not the first one: the shapes differ (a commit
          // with no branch ref has one less meta line), and it is the shortest
          // card that exposes a floor the content never reaches.
          const cards = [...list.querySelectorAll('.commit-row-body')];
          const worst = cards
            .map((el) => {
              const body = el.querySelector('.commit-row-main');
              if (!body) return null;
              const s = getComputedStyle(el);
              const inner = el.getBoundingClientRect().height - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom);
              return { el, body, slack: Math.round(inner - body.getBoundingClientRect().height) };
            })
            .filter(Boolean)
            .sort((a, b) => b.slack - a.slack)[0];
          const card = worst ? worst.el : list.querySelector('.commit-row-body');
          const main = worst ? worst.body : (card ? card.querySelector('.commit-row-main') : null);
          if (!card || !main) return null;
          const clipped = [...list.querySelectorAll('.card-repo, .commit-row-meta span, .commit-ref-chip')]
            .filter((el) => el.scrollWidth > el.clientWidth + 1)
            .map((el) => (el.textContent || '').trim().slice(0, 28));
          const meta = card.querySelector('.commit-row-meta');
          // The meta's own height says how many lines it takes: one line is the bug.
          const metaHeight = meta ? Math.round(meta.getBoundingClientRect().height) : 0;
          const style = getComputedStyle(card);
          const inner = card.getBoundingClientRect().height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
          const innerWidth = card.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          return {
            listWidth: Math.round(list.clientWidth),
            // The facts under the subject span the card, not the column left
            // of the sha and its actions.
            metaSpan: meta ? Math.round(innerWidth - meta.getBoundingClientRect().width) : null,
            rows: cards.length,
            cardHeight: Math.round(card.getBoundingClientRect().height),
            contentHeight: Math.round(main.getBoundingClientRect().height),
            // What is reserved and never drawn into.
            slack: Math.round(inner - main.getBoundingClientRect().height),
            // How many lines the meta facts occupy: one line is the bug.
            metaHeight,
            clipped,
          };
        })(),
        // How far short of the LIST the two supporting columns stop. Activity's
        // three columns all run to the bottom of the window; Commits' overview
        // and rail stop well above it, so the page reads as unfinished next to
        // every other tab. Measured against the list beside them rather than
        // against the viewport, since the list is what sets the pane height.
        columnFill: (() => {
          const listRect = list.getBoundingClientRect();
          const overviewRect = overview.getBoundingClientRect();
          const railRect = rail.getBoundingClientRect();
          return {
            list: Math.round(listRect.height),
            overview: Math.round(overviewRect.height),
            rail: Math.round(railRect.height),
            overviewShort: Math.round(listRect.bottom - overviewRect.bottom),
            // ...and the space has to carry DATA. Every plot in these columns is
            // height:100% of a fixed box, so a column that fills by stretching its
            // cards without growing their charts would just move the blank space
            // inside the cards -- the exact thing the commit card fix removed.
            chartPx: Math.round((rail.querySelector(".live-rank-chart") || { getBoundingClientRect: () => ({ height: 0 }) }).getBoundingClientRect().height),
            stripPx: Math.round((overview.querySelector(".rail-hours") || { getBoundingClientRect: () => ({ height: 0 }) }).getBoundingClientRect().height),
            blockSlack: Math.max(0, ...[...rail.querySelectorAll(":scope > .rail-block")].map((b) => {
              const kids = [...b.children];
              if (kids.length === 0) return 0;
              const last = kids[kids.length - 1].getBoundingClientRect().bottom;
              const st = getComputedStyle(b);
              return Math.round(b.getBoundingClientRect().bottom - parseFloat(st.paddingBottom) - last);
            })),
            railShort: Math.round(listRect.bottom - railRect.bottom),
          };
        })(),
        // The BARS, not the boxes that hold them. Every fill in these columns sizes
        // itself with a PERCENTAGE (rank-scale.ts returns "37%"), which only
        // resolves against a definite parent height -- so a container that grows
        // by flex with an auto height silently collapses every bar to nothing
        // while the card around it looks perfectly filled. Asserting the
        // container height cannot see that; asserting the drawn bar can.
        drawnBars: (() => {
          const tallest = (sel) => {
            const nodes = [...document.querySelectorAll(sel)];
            if (nodes.length === 0) return null;
            return Math.round(Math.max(...nodes.map((n) => n.getBoundingClientRect().height)));
          };
          return {
            dayBar: tallest('.commits-overview .rail-daybars .rail-daybar-fill'),
            hourBar: tallest('.commits-overview .rail-hours .rail-daybar-fill'),
            rankBar: tallest('.commits-rail .live-rank-bar'),
          };
        })(),
        repoRows: rail.querySelectorAll('.live-rank-chart-repos .live-rank-item').length,
      };
    })()`,
    returnByValue: true,
  })).result.value || { found: false };

  // The directory resolves a person's facets to one ranked row. The sample
  // contract carries the same maintainer under two logins across its two hosts,
  // which is the cross-key case the field exists for.
  const commitsAuthorMerge = (await send("Runtime.evaluate", {
    expression: `(() => {
      const rail = document.querySelector('.commits-rail');
      if (!rail) return { found: false };
      const block = [...rail.querySelectorAll('.rail-block')]
        .find((el) => (el.querySelector('.rail-block-title')?.textContent || '').trim() === 'Top authors');
      if (!block) return { found: false, hasRail: true };
      const rows = [...block.querySelectorAll('.live-rank-item')]
        .map((el) => (el.querySelector('.activity-rank-actor-name')?.textContent || '').trim())
        .filter(Boolean);
      const maintainer = [...block.querySelectorAll('.live-rank-item')]
        .find((el) => (el.querySelector('.activity-rank-actor-name')?.textContent || '').trim() === 'maintainer');
      return { found: true, rows, avatarSrc: maintainer?.querySelector('.live-avatar-image img')?.getAttribute('src') || '', hasMerged: rows.includes('maintainer'), hasFacet: rows.includes('gl-maintainer') };
    })()`,
    returnByValue: true,
  })).result.value || { found: false };

  // A rail row is navigation: clicking a Top repos bar must apply the repo filter
  // the row describes. Asserting the hash proves the click reached the SAME
  // route-backed state the dropdown writes, not a private highlight.
  const commitsRailFilter = (await send("Runtime.evaluate", {
    expression: `(() => {
      const before = location.hash;
      const row = document.querySelector('.commits-rail .live-rank-chart-repos .live-rank-item-action');
      if (!row) return { clicked: false };
      row.click();
      return { clicked: true, before, after: location.hash };
    })()`,
    returnByValue: true,
  })).result.value || { clicked: false };
  await sleep(350);
  const commitsRailFilterApplied = (await send("Runtime.evaluate", {
    expression: `(() => ({
      hash: location.hash,
      hasRepoParam: /[?&]repo=/.test(location.hash),
      pressed: !!document.querySelector('.commits-rail .live-rank-item-action[aria-pressed="true"]'),
    }))()`,
    returnByValue: true,
  })).result.value || {};
  // The facet rule, which nothing else pins: each ranked list is counted with
  // every filter applied EXCEPT its own. Without this, wiring both rail sources
  // to the visible `commits` would keep every other assertion here green while
  // leaving the rail with nowhere to click next.
  const commitsRailFacet = (await send("Runtime.evaluate", {
    expression: `(() => {
      const repoRows = [...document.querySelectorAll('.commits-rail .live-rank-chart-repos .live-rank-item')];
      const rowsInList = document.querySelectorAll('.commit-list .commit-row').length;
      const pressed = document.querySelector('.commits-rail .live-rank-item-action[aria-pressed="true"]');
      return {
        // Still offers repos other than the one now selected.
        repoRows: repoRows.length,
        pressedRows: document.querySelectorAll('.commits-rail .live-rank-item-action[aria-pressed="true"]').length,
        // Sanity: the LIST really did narrow, so the rail keeping its breadth is
        // a deliberate difference and not just "nothing was filtered".
        rowsInList,
        pressedLabel: pressed ? (pressed.getAttribute('aria-label') || '') : '',
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // Picking a source while a repo is pinned must drop the repo: the pair is
  // unsatisfiable, and leaving it lights two chips over an empty list.
  // Pin a branch first, in its own step: writing the route re-renders the page,
  // so a chip node captured before that would be detached by the time it is
  // clicked.
  const commitsBranchPin = (await send("Runtime.evaluate", {
    expression: `(() => {
      const select = document.querySelector('.commits-page .commit-branch-select select');
      const option = select && [...select.options].find((o) => o.value);
      if (!select || !option) return { pinned: false };
      select.value = option.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return { pinned: true, branch: option.value };
    })()`,
    returnByValue: true,
  })).result.value || { pinned: false };
  await sleep(300);

  const commitsSourceChip = (await send("Runtime.evaluate", {
    expression: `(() => {
      const group = document.querySelector('.commits-page .commits-source-group');
      if (!group) return { found: false };
      const chips = [...group.querySelectorAll('.toggle')];
      const params0 = new URLSearchParams(location.hash.replace(/^#\\/?[a-z-]*\\??/, ''));
      const target = chips.find((c) => !c.classList.contains('toggle-on'));
      if (!target) return { found: true, clicked: false, chips: chips.length };
      target.click();
      return {
        found: true,
        clicked: true,
        chips: chips.length,
        repoBefore: params0.get('repo'),
        branchBefore: params0.get('branch'),
      };
    })()`,
    returnByValue: true,
  })).result.value || { found: false };
  await sleep(300);
  const commitsSourceChipApplied = (await send("Runtime.evaluate", {
    expression: `(() => {
      const params = new URLSearchParams(location.hash.replace(/^#\\/?[a-z-]*\\??/, ''));
      const group = document.querySelector('.commits-page .commits-source-group');
      return {
        hasSource: !!params.get('source'),
        hasRepo: !!params.get('repo'),
        hasBranch: !!params.get('branch'),
        pressed: [...(group?.querySelectorAll('.toggle-on') || [])].length,
        rows: document.querySelectorAll('.commit-row').length,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};

  // Leave the page unfiltered for the checks below.
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  await sleep(350);

  // Selecting a commit row inserts the detail before the digest, which makes
  // the full commit message readable while moving the original range context
  // down intact.
  const commitDetailSelect = (await send("Runtime.evaluate", {
    expression: `(() => {
      const row = document.querySelector('.commit-list .commit-row');
      if (!row) return { clicked: false };
      row.click();
      return { clicked: true };
    })()`,
    returnByValue: true,
  })).result.value || { clicked: false };
  await sleep(300);
  await captureSelectionSurface('Commits', '.commit-row-selected .commit-row-body', '.commit-row-selected');
  const commitDetailShown = (await send("Runtime.evaluate", {
    expression: `(() => {
      const shaText = (document.querySelector('.commit-detail-sha')?.textContent || '').trim();
      const rowSha = (document.querySelector('.commit-row-selected .commit-sha-text, .commit-row-selected .commit-sha')?.textContent || '').trim();
      const detail = document.querySelector('.commit-detail-card');
      const overview = document.querySelector('.commits-overview');
      const context = document.querySelector('.commits-context');
      const detailRect = detail?.getBoundingClientRect();
      const overviewRect = overview?.getBoundingClientRect();
      const navigationRect = context?.querySelector(':scope > .commit-detail-nav')?.getBoundingClientRect();
      return {
        hasDetail: !!detail,
        // Detail participates in normal flow before the overview, so the range
        // context moves down instead of sitting underneath the selected card.
        hasDigest: !!document.querySelector('.commits-overview .rail-daybars, .commits-overview .stack-cols'),
        sharesContext: !!detail?.closest('.commits-context')?.contains(overview),
        overviewStartsAfterDetail: !!detailRect && !!overviewRect && overviewRect.top >= detailRect.bottom,
        navigationHidden: !navigationRect,
        flowGap: detailRect && overviewRect ? Math.round(overviewRect.top - detailRect.bottom) : null,
        contextGap: context ? Math.round(parseFloat(getComputedStyle(context).rowGap) || 0) : null,
        railStillThere: !!document.querySelector('.commits-rail .rail-block'),
        selectedRows: document.querySelectorAll('.commit-row-selected').length,
        hasTitle: !!document.querySelector('.commit-detail-title'),
        // The detail is where the COMPLETE identifier has to be legible; the row
        // beside it already carries the abbreviation.
        shaLength: shaText.length,
        shaIsHex: /^[0-9a-f]{40}$/.test(shaText),
        rowShaShorter: rowSha.length > 0 && rowSha.length < shaText.length,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // Clicking the same row again returns to the digest.
  await send("Runtime.evaluate", {
    expression: "document.querySelector('.commit-row-selected')?.click()",
  });
  await sleep(300);
  const commitDetailToggledOff = (await send("Runtime.evaluate", {
    expression: `(() => ({
      hasDetail: !!document.querySelector('.commit-detail-card'),
      hasDigest: !!document.querySelector('.commits-overview .rail-daybars, .commits-overview .stack-cols'),
      railStillThere: !!document.querySelector('.commits-rail .rail-block'),
    }))()`,
    returnByValue: true,
  })).result.value || {};

  // At each responsive shape, the complete overview must begin after the
  // selected commit card in normal flow. Scroll the context itself into view
  // because it follows the list in the single-column tier.
  const commitDetailVisibilityByViewport = [];
  for (const vp of [
    { name: "compact-split", width: 1000, height: 1440 },
    { name: "three-column-boundary", width: 1280, height: 1440 },
    { name: "laptop", width: 1880, height: 1080 },
    { name: "panes", width: 2560, height: 1440 },
  ]) {
    await send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false });
    await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
    await sleep(300);
    await waitHtml("document.querySelector('.commit-list .commit-row')");
    await send("Runtime.evaluate", { expression: "document.querySelector('.commit-list .commit-row').click()" });
    await sleep(300);
    await send("Runtime.evaluate", { expression: "document.querySelector('.commits-context')?.scrollIntoView({ block: 'start' })" });
    await sleep(150);
    const visible = (await send("Runtime.evaluate", {
      expression: `(() => {
        const context = document.querySelector('.commits-context');
        const detail = context?.querySelector('.commit-detail-card');
        const overview = context?.querySelector('.commits-overview');
        if (!context || !detail || !overview) return { found: false };
        const detailRect = detail.getBoundingClientRect();
        const overviewRect = overview.getBoundingClientRect();
        const navigationRect = context.querySelector(':scope > .commit-detail-nav')?.getBoundingClientRect();
        const blocks = [...overview.querySelectorAll(':scope > .rail-block')];
        const firstBlockRect = blocks[0]?.getBoundingClientRect();
        const contextGap = Math.round(parseFloat(getComputedStyle(context).rowGap) || 0);
        return {
          found: true,
          hasDigest: !!overview.querySelector('.rail-daybars, .stack-cols'),
          sharesContext: detail.closest('.commits-context') === context && overview.closest('.commits-context') === context,
          overviewHidden: getComputedStyle(overview).display === "none",
          overviewStartsAfterDetail: overviewRect.top >= detailRect.bottom,
          navigationHidden: !navigationRect,
          flowGap: Math.round(overviewRect.top - detailRect.bottom),
          contextGap,
          sameWidth: Math.abs(overviewRect.width - detailRect.width) <= 1,
          overviewShort: Math.round(document.querySelector('.commit-list')?.getBoundingClientRect().bottom - overviewRect.bottom),
          firstBlockVisiblePx: firstBlockRect
            ? Math.max(0, Math.min(firstBlockRect.bottom, innerHeight) - Math.max(firstBlockRect.top, 0))
            : 0,
        };
      })()`,
      returnByValue: true,
    })).result.value || { found: false };
    commitDetailVisibilityByViewport.push({ tier: vp.name, width: vp.width, ...visible });
    await send("Runtime.evaluate", { expression: "document.querySelector('.commit-detail-back')?.click()" });
    await sleep(200);
  }

  // Restore the ordinary desktop tier for the interaction checks that follow.
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1080, deviceScaleFactor: 1, mobile: false });
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  await sleep(300);

  // Keyboard reachability. Opening the detail is the only way to read a full
  // commit message, so a mouse-only path would put that behind a pointer.
  const commitRowKeyboard = (await send("Runtime.evaluate", {
    expression: `(() => {
      const row = document.querySelector('.commit-list .commit-row');
      if (!row) return { found: false };
      const focusable = row.tabIndex >= 0;
      row.focus();
      const focused = document.activeElement === row;
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return { found: true, focusable, focused };
    })()`,
    returnByValue: true,
  })).result.value || { found: false };
  await sleep(300);
  const commitRowKeyboardOpened = (await send("Runtime.evaluate", {
    expression: "!!document.querySelector('.commit-detail-card')",
    returnByValue: true,
  })).result.value === true;
  // Selection is component state, not route state, so re-setting the same hash
  // would leave the detail open and hide the digest from the next probe. Close
  // it through the control a viewer would use.
  await send("Runtime.evaluate", { expression: "document.querySelector('.commit-detail-back')?.click()" });
  await sleep(300);

  // Rail rows must be real buttons with a real pressed state. An explicit
  // role="listitem" on the button would silently discard aria-pressed.
  const railRowSemantics = (await send("Runtime.evaluate", {
    expression: `(() => {
      const btn = document.querySelector('.commits-rail .live-rank-chart-repos .live-rank-item-action');
      if (!btn) return { found: false };
      const before = btn.getAttribute('aria-pressed');
      btn.click();
      return {
        found: true,
        tag: btn.tagName,
        explicitRole: btn.getAttribute('role'),
        inListitem: !!btn.closest('[role="listitem"]'),
        pressedBefore: before,
      };
    })()`,
    returnByValue: true,
  })).result.value || { found: false };
  await sleep(350);
  const railRowPressedAfter = (await send("Runtime.evaluate", {
    expression: "document.querySelector('.commits-rail .live-rank-item-action.live-rank-item-on')?.getAttribute('aria-pressed') ?? null",
    returnByValue: true,
  })).result.value;
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  await sleep(300);

  // Below the split floor: the rail stacks under the list instead of squeezing it.
  // 1024 rather than 1280 — 1280 is what the Android wide-layout setting pins the
  // viewport to, so it now sits ABOVE the floor on purpose and the pair is probed
  // there instead (see commitsRailWide below).
  await send("Emulation.setDeviceMetricsOverride", { width: 1024, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(250);
  const commitsRailNarrow = (await send("Runtime.evaluate", {
    expression: `(() => {
      const list = document.querySelector('.commit-list');
      const rail = document.querySelector('.commits-rail');
      if (!list || !rail) return { found: false };
      const listRect = list.getBoundingClientRect();
      const railRect = rail.getBoundingClientRect();
      return { found: true, stacked: railRect.top >= listRect.top, sideBySide: railRect.left >= listRect.right - 2 };
    })()`,
    returnByValue: true,
  })).result.value || { found: false };

  // The forced wide viewport: side by side, and using the whole row. A foldable
  // with wide layout on lands here, and used to get the rail stacked under a
  // full-width list.
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 891, deviceScaleFactor: 1, mobile: false });
  await sleep(250);
  const commitsRailForcedWide = (await send("Runtime.evaluate", {
    expression: `(() => {
      const list = document.querySelector(".commit-list");
      const rail = document.querySelector(".commits-rail");
      if (!list || !rail) return { found: false };
      const listRect = list.getBoundingClientRect();
      const railRect = rail.getBoundingClientRect();
      // Same reason as the Activity probe: against the shell content box, so a
      // cap on .commits-page or any other ancestor cannot hide the slack.
      const shell = document.querySelector(".app-wide");
      const shellStyle = shell ? getComputedStyle(shell) : null;
      const avail = shell
        ? shell.getBoundingClientRect().right - parseFloat(shellStyle.paddingRight || "0")
        : null;
      // The gap in the TWO-column tier, which has its own grid and its own
      // row-spanning list. The pane beside the list here is the overview, and
      // there is no third column to compare against, so this is measured against
      // the resolved token instead of against a sibling gap.
      const overview = document.querySelector(".commits-overview");
      const split = document.querySelector(".commits-split");
      const card = list.querySelector(".commit-row");
      return {
        found: true,
        sideBySide: railRect.left >= listRect.right - 2,
        listWidth: Math.round(listRect.width),
        railWidth: Math.round(railRect.width),
        deadRight: avail != null ? Math.round(avail - Math.max(listRect.right, railRect.right)) : -1,
        paneGap: overview && split && card
          ? {
              left: Math.round(overview.getBoundingClientRect().left - card.getBoundingClientRect().right),
              token: Math.round(parseFloat(getComputedStyle(split).getPropertyValue("--pane-gap")) || 0),
              gutterPx: Math.round(list.offsetWidth - list.clientWidth),
            }
          : null,
      };
    })()`,
    returnByValue: true,
  })).result.value || { found: false };

  // The Commits fill rule across the tiers it is bounded by, not just the one it
  // was designed at. Filling the columns at 1880 says nothing about 1280, where
  // the overview and the rail share a column and a pane height each would make
  // the page two viewports tall, or about 2300, where the rail's charts relayout
  // to fixed rows that a grown chart cannot fill, or about 2560, where the
  // columns stop growing charts at all and fill with list rows instead.
  const commitsFillTiers = [];
  const commitsAuthorNameWidths = [];
  for (const vp of [{ name: "narrow", width: 933, height: 704 }, { name: "two-column", width: 1279, height: 891 }, { name: "three-column", width: 1280, height: 1080 }, { name: "three-column", width: 1360, height: 1080 }, { name: "stack", width: 1512, height: 945 }, { name: "stack", width: 2300, height: 1440 }, { name: "panes", width: 2560, height: 1440 }]) {
    await send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false });
    await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
    await sleep(400);
    await waitHtml("document.querySelector('.commits-page .commit-list')");
    const r = (await send("Runtime.evaluate", {
      expression: `(() => {
        const doc = document.documentElement;
        const list = document.querySelector('.commit-list');
        const overview = document.querySelector('.commits-overview');
        const rail = document.querySelector('.commits-rail:not(.commit-detail)');
        const dayBlock = overview?.querySelector(':scope > .rail-block:has(.rail-daybars)');
        const dayStrip = overview?.querySelector('.rail-daybars');
        const blockTail = (root) => root
          ? Math.max(0, ...[...root.querySelectorAll(':scope > .rail-block')].map((b) => {
              const kids = [...b.children];
              if (kids.length === 0) return 0;
              const st = getComputedStyle(b);
              return Math.round(b.getBoundingClientRect().bottom - parseFloat(st.paddingBottom) - parseFloat(st.borderBottomWidth || '0') - kids[kids.length - 1].getBoundingClientRect().bottom);
            }))
          : 0;
        // Blank space INSIDE a chart: a flex-grown box around bars that did not
        // move is invisible at the block boundary.
        const chartTail = Math.max(0, ...[...document.querySelectorAll('.commits-rail:not(.commit-detail) .live-rank-chart')].map((c) => {
          const items = [...c.querySelectorAll('.live-rank-item')];
          if (items.length === 0) return 0;
          const lowest = Math.max(...items.map((i) => i.getBoundingClientRect().bottom));
          return Math.round(c.getBoundingClientRect().bottom - lowest);
        }));
        return {
          // A dashboard that fits the window must keep fitting it.
          pageOverflow: Math.round(doc.scrollHeight - doc.clientHeight),
          // The rule's SCOPE, asserted directly: a pane-height floor outside the
          // three-column tier is what made the page two screens tall.
          minHeightPx: rail ? Math.round(parseFloat(getComputedStyle(rail).minHeight) || 0) : null,
          overviewDisplay: overview ? getComputedStyle(overview).display : null,
          dayBlockGrow: dayBlock ? Number.parseFloat(getComputedStyle(dayBlock).flexGrow) : null,
          dayStripGrow: dayStrip ? Number.parseFloat(getComputedStyle(dayStrip).flexGrow) : null,
          overviewShort: list && overview ? Math.round(list.getBoundingClientRect().bottom - overview.getBoundingClientRect().bottom) : null,
          railShort: list && rail ? Math.round(list.getBoundingClientRect().bottom - rail.getBoundingClientRect().bottom) : null,
          overviewTail: blockTail(overview),
          railTail: blockTail(rail),
          chartTail,
        };
      })()`,
      returnByValue: true,
    })).result.value || {};
    if (vp.width >= 1279) commitsFillTiers.push({ tier: vp.name, width: vp.width, ...r });
    if (vp.width === 1280 || vp.width === 933 || vp.width === 1512) {
      const nameLayout = (await send("Runtime.evaluate", {
        expression: `(() => {
          const block = [...document.querySelectorAll('.commits-rail .rail-block')]
            .find((el) => (el.querySelector('.rail-block-title')?.textContent || '').trim() === 'Top authors');
          const row = block?.querySelector('.live-rank-item');
          const name = row?.querySelector('.activity-rank-actor-name');
          const bar = row?.querySelector('.live-rank-bar-cell');
          if (!row || !name || !bar) return { found: false };
          const accessibleNode = row.querySelector('[aria-label]');
          const originalLabel = (name.textContent || '').trim();
          const fullName = 'WWWWWWWWWWWWWWWWWWWWWWWW';
          const accessibleOriginal = accessibleNode?.getAttribute('aria-label') || '';
          const accessibleBase = accessibleOriginal.split(' · ')[0] || originalLabel;
          const accessibleName = accessibleOriginal.replace(accessibleBase, fullName);
          if (accessibleNode) accessibleNode.setAttribute('aria-label', accessibleName);
          const tip = row.querySelector('.rank-name-tip');
          if (tip) tip.textContent = fullName;
          // The narrow and three-column tiers normally show only the avatar;
          // retain the synthetic full name in their accessible name and tip.
          // The stack tier displays the name and exercises clipping directly.
          name.textContent = fullName;
          const nameBox = name.getBoundingClientRect();
          const barBox = bar.getBoundingClientRect();
          const style = getComputedStyle(name);
          const result = {
            found: true,
            width: ${vp.width},
            label: fullName,
            originalLabel,
            accessibleName,
            tipText: tip?.textContent || '',
            visible: name.getClientRects().length > 0 && nameBox.width > 0,
            nameWidth: Math.round(nameBox.width),
            nameScrollWidth: name.scrollWidth,
            railOverflowX: (() => { const rail = row.closest('.commits-rail'); return !!rail && rail.scrollWidth > rail.clientWidth + 1; })(),
            card: { x: block.getBoundingClientRect().x, y: block.getBoundingClientRect().y, width: block.getBoundingClientRect().width, height: block.getBoundingClientRect().height },
            ellipsis: style.textOverflow === 'ellipsis' && style.overflow === 'hidden' && style.whiteSpace === 'nowrap',
            overlap: nameBox.right > barBox.left + 1 && nameBox.left < barBox.right - 1 && nameBox.bottom > barBox.top + 1 && nameBox.top < barBox.bottom - 1,
          };
          return result;
        })()`,
        returnByValue: true,
      })).result.value || {};
      commitsAuthorNameWidths.push(nameLayout);
    }
    if (vp.width === 1512 && process.env.SYMPHONY_BOARD_SMOKE_SHOTS) {
      const card = (await send("Runtime.evaluate", {
        expression: `(() => {
          const block = [...document.querySelectorAll('.commits-rail .rail-block')]
            .find((el) => (el.querySelector('.rail-block-title')?.textContent || '').trim() === 'Top authors');
          const name = block?.querySelector('.activity-rank-actor-name');
          if (!block || !name) return null;
          const row = name.closest('.live-rank-item');
          const fullName = 'WWWWWWWWWWWWWWWWWWWWWWWW';
          const accessibleNode = row?.querySelector('[aria-label]');
          const accessibleName = accessibleNode?.getAttribute('aria-label') || '';
          const accessibleBase = accessibleName.split(' · ')[0] || (name.textContent || '').trim();
          if (accessibleNode) accessibleNode.setAttribute('aria-label', accessibleName.replace(accessibleBase, fullName));
          name.textContent = fullName;
          const tip = row?.querySelector('.rank-name-tip');
          if (tip) tip.textContent = fullName;
          tip?.style.setProperty('display', 'none');
          const box = block.getBoundingClientRect();
          return { x: box.x, y: box.y, width: box.width, height: box.height };
        })()`,
        returnByValue: true,
      })).result.value;
      if (card) {
        const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { ...card, scale: 1 } });
        const { mkdirSync, writeFileSync } = await import("node:fs");
        mkdirSync(process.env.SYMPHONY_BOARD_SMOKE_SHOTS, { recursive: true });
        writeFileSync(join(process.env.SYMPHONY_BOARD_SMOKE_SHOTS, "top-authors-laptop.png"), Buffer.from(shot.data, "base64"));
      }
    }
  }
  // The laptop tier at a 14" MacBook Pro's default scaling: the wide tier's
  // panes, one stack per column, each scrolling inside itself.
  await send("Emulation.setDeviceMetricsOverride", { width: 1512, height: 945, deviceScaleFactor: 1, mobile: false });
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  await sleep(400);
  await waitHtml("document.querySelector('.commits-page .commit-list .commit-row')");
  const commitsStack = (await send("Runtime.evaluate", {
    expression: `(() => {
      const doc = document.documentElement;
      const list = document.querySelector('.commit-list');
      const overview = document.querySelector('.commits-overview');
      const rail = document.querySelector('.commits-rail:not(.commit-detail)');
      const titles = (root) => [...(root?.querySelectorAll(':scope > .rail-block') || [])].map((b) => (b.querySelector('.rail-block-title, h3')?.textContent || '').trim());
      const scrolls = (el) => !!el && getComputedStyle(el).overflowY === 'auto' && el.scrollHeight > el.clientHeight;
      const blockOf = (root, title) => [...(root?.querySelectorAll(':scope > .rail-block') || [])].find((b) => (b.querySelector('.rail-block-title')?.textContent || '').trim() === title);
      const visible = (els) => [...els].filter((el) => getComputedStyle(el).display !== 'none');
      const plot = rail?.querySelector('.live-rank-plot');
      const authorHead = [...(rail?.querySelectorAll('.rank-head.rank-cols-authors > span') || [])].filter((el) => getComputedStyle(el).display !== 'none').map((el) => (el.textContent || '').trim());
      const card = list?.querySelector('.commit-row-body');
      const meta = card?.querySelector('.commit-row-meta');
      const cardStyle = card ? getComputedStyle(card) : null;
      const cardInner = card ? card.clientWidth - parseFloat(cardStyle.paddingLeft) - parseFloat(cardStyle.paddingRight) : 0;
      // Anything wider than its pane, anywhere in the two columns.
      const spill = [...document.querySelectorAll('.commits-overview .rail-block, .commits-rail:not(.commit-detail) .rail-block')].filter((b) => b.scrollWidth > b.clientWidth + 1).map((b) => (b.querySelector('.rail-block-title, h3')?.textContent || '').trim());
      return {
        panes: [overview?.dataset.panes ?? null, rail?.dataset.panes ?? null],
        rowLayout: list?.dataset.rowLayout ?? null,
        overviewBlocks: titles(overview),
        railBlocks: titles(rail),
        tiles: overview?.querySelectorAll('.hm-summary > div').length ?? 0,
        overviewScrolls: scrolls(overview),
        railScrolls: scrolls(rail),
        overviewShort: list && overview ? Math.round(list.getBoundingClientRect().bottom - overview.getBoundingClientRect().bottom) : null,
        railShort: list && rail ? Math.round(list.getBoundingClientRect().bottom - rail.getBoundingClientRect().bottom) : null,
        rankFlow: plot ? getComputedStyle(plot).gridAutoFlow : null,
        authorHead,
        // The facts a row draws, which must be the columns its head names.
        authorRowFacts: visible(blockOf(rail, 'Top authors')?.querySelector('.live-rank-extra')?.children || []).length,
        typeRows: blockOf(rail, 'Commit types')?.querySelectorAll('.live-rank-item').length ?? 0,
        // A pane wider than its column scrolls the COLUMN sideways, which
        // neither the pane nor the document shows as overflow.
        overviewScrollX: overview ? overview.scrollWidth - overview.clientWidth : null,
        railScrollX: rail ? rail.scrollWidth - rail.clientWidth : null,
        metaSpan: card && meta ? Math.round(cardInner - meta.getBoundingClientRect().width) : null,
        cardHeight: card ? Math.round(card.getBoundingClientRect().height) : null,
        spill,
        pageOverflowX: Math.round(doc.scrollWidth - doc.clientWidth),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // What the document already overflows by below the wide tier, so the wide
  // tier is held to "no worse" rather than to a number this fixture's header
  // decides.
  const commitsPageOverflowBaseline = commitsFillTiers.find((t) => t.width === 1360)?.pageOverflow ?? 0;
  // Selecting a commit swaps the middle column for the detail card, whose root
  // carries the same class the fill rule targets.
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1080, deviceScaleFactor: 1, mobile: false });
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  await sleep(300);
  await waitHtml("document.querySelector('.commit-list .commit-row')");
  await send("Runtime.evaluate", { expression: "document.querySelector('.commit-list .commit-row').click()" });
  await sleep(350);
  const commitsDetailFill = (await send("Runtime.evaluate", {
    expression: `(() => {
      const card = document.querySelector('.commit-detail .commit-detail-card');
      if (!card) return { found: false };
      const kids = [...card.children];
      const st = getComputedStyle(card);
      const lowest = kids.length ? Math.max(...kids.map((k) => k.getBoundingClientRect().bottom)) : card.getBoundingClientRect().top;
      return {
        found: true,
        height: Math.round(card.getBoundingClientRect().height),
        tail: Math.round(card.getBoundingClientRect().bottom - parseFloat(st.paddingBottom) - lowest),
      };
    })()`,
    returnByValue: true,
  })).result.value || { found: false };
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  await sleep(200);

  // Activity's third column: present above the breakpoint, absent below it.
  const activityRailByViewport = [];
  for (const vp of [{ name: "wide", width: 1880 }, { name: "at-breakpoint", width: 1400 }, { name: "below", width: 1399 }]) {
    await send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: 1080, deviceScaleFactor: 1, mobile: false });
    await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
    await sleep(400);
    await waitHtml("document.querySelector('.activity-page')");
    const r = (await send("Runtime.evaluate", {
      expression: `(() => {
        const layout = document.querySelector('.activity-layout');
        const rail = document.querySelector('.activity-panes-rail');
        const columns = layout ? getComputedStyle(layout).gridTemplateColumns.trim().split(/\\s+/).length : 0;
        const titles = rail ? [...rail.querySelectorAll('.rail-block-title')].map((el) => (el.textContent || '').trim()) : [];
        const who = rail ? [...rail.querySelectorAll('.rail-block')]
          .find((el) => (el.querySelector('.rail-block-title')?.textContent || '').trim() === 'Who') : null;
        const maintainer = who ? [...who.querySelectorAll('.live-rank-item')]
          .find((el) => (el.querySelector('.activity-rank-actor-name')?.textContent || '').trim() === 'maintainer') : null;
        const list = document.querySelector('.activity-list');
        const row = list ? list.querySelector('.activity-row') : null;
        const overview = document.querySelector('.activity-context');
        return {
          hasRail: !!rail,
          columns,
          titles,
          maintainerAvatarSrc: maintainer?.querySelector('.live-avatar-image img')?.getAttribute('src') || '',
          hours: rail ? rail.querySelectorAll('.rail-hourbar').length : 0,
          // Same reader-facing measure as the Commits split: the whitespace
          // between the last pixel the feed paints and the panel beside it. The
          // feed is a scroller too, so its bar eats into its own track.
          // Compared against the RESOLVED token rather than a literal, so
          // retuning --pane-gap retunes this with it and only a gap that stops
          // matching the rest of the page fails here.
          paneGaps: list && row && overview
            ? {
                left: Math.round(overview.getBoundingClientRect().left - row.getBoundingClientRect().right),
                token: Math.round(parseFloat(getComputedStyle(layout || document.documentElement).getPropertyValue('--pane-gap')) || 0),
                gutterPx: Math.round(list.offsetWidth - list.clientWidth),
              }
            : null,
        };
      })()`,
      returnByValue: true,
    })).result.value || {};
    activityRailByViewport.push({ viewport: vp.name, width: vp.width, ...r });
  }

  // Ultrawide: both rails flow their blocks two-up above 2200px, which halves the
  // width each block gets. A ranked chart has a hard minimum — six bars at 26px
  // plus five 8px gaps — and .rail-block sets no overflow, so a rail that did NOT
  // gain width before splitting spills its bars across the neighbouring column.
  // Measured at 2560 rather than 2200 so it is a clear case, not a boundary one.

  // --- pane gap consistency ------------------------------------------------
  // Every pane-to-pane gap reads one token. The pages had drifted to four
  // different values (4 / 12 / 14 / 16px), so moving between tabs changed the
  // rhythm and the 4px master-detail splits read as a seam. This asserts the
  // RESOLVED value on each page, so a layout that hard-codes its own gap again
  // is caught rather than merely looking slightly off.

  // --- rank avatar link + instant name tip --------------------------------
  // The buffer card's avatars used to be deliberately unlinked with an arrow
  // cursor (#616). They now open the provider profile when the contract carries
  // one, and the name appears through a CSS tip rather than the browser's native
  // `title`, which waits about a second and will not re-arm until the pointer
  // leaves and returns.
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1080, deviceScaleFactor: 1, mobile: false });
  await send("Runtime.evaluate", { expression: "location.hash = '#/live'" });
  await sleep(400);
  await waitHtml("document.querySelector('.live-page')");
  const rankAvatarAffordance = (await send("Runtime.evaluate", {
    expression: `(() => {
      // An actor the contract carries no profile URL for stays a plain span, so
      // pick a row that HAS one — and check an unlinked one separately, since
      // "everything became a link" would be just as wrong.
      const withAvatar = [...document.querySelectorAll('.live-rank-item')]
        .find((i) => i.querySelector('.live-rank-footer a.live-avatar'));
      if (!withAvatar) return { found: false };
      const avatar = withAvatar.querySelector('.live-rank-footer a.live-avatar');
      const unlinked = document.querySelector('.live-rank-footer span.live-avatar');
      const tip = withAvatar.querySelector('.rank-name-tip');
      const tipStyle = tip ? getComputedStyle(tip) : null;
      return {
        found: true,
        tag: avatar.tagName,
        href: avatar.getAttribute('href') || '',
        cursor: getComputedStyle(avatar).cursor,
        // The browser's own tooltip must be gone, or it would still fire on top
        // of the CSS one with its own delay.
        nativeTitle: avatar.getAttribute('title'),
        hasTip: !!tip,
        tipText: tip ? (tip.textContent || '').trim() : '',
        tipHiddenAtRest: tipStyle ? tipStyle.visibility === 'hidden' : null,
        // No entry delay: the whole point of replacing the native tooltip.
        tipDelay: tipStyle ? tipStyle.transitionDelay : '',
        unlinkedTag: unlinked ? unlinked.tagName : null,
        unlinkedCursor: unlinked ? getComputedStyle(unlinked).cursor : null,
      };
    })()`,
    returnByValue: true,
  })).result.value || { found: false };

  // --- Activity feed row budget + column ratio ----------------------------
  // The rows are virtualized at a fixed height and clip their overflow, so a
  // title that now wraps to two lines must still fit inside the box or the meta
  // and ref chips are silently cut off the bottom. Measure the rendered content
  // against the row rather than trusting the constant.
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1080, deviceScaleFactor: 1, mobile: false });
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
  await sleep(420);
  await waitHtml("document.querySelector('.activity-page')");
  const activityRowFit = (await send("Runtime.evaluate", {
    expression: `(() => {
      const layout = document.querySelector('.activity-layout');
      const cols = layout ? getComputedStyle(layout).gridTemplateColumns.trim().split(/\\s+/).map((v) => Math.round(parseFloat(v))) : [];
      const total = cols.reduce((a, b) => a + b, 0);
      const rows = [...document.querySelectorAll('.activity-row')].slice(0, 12);
      const overflowing = [];
      let wrapped = 0;
      for (const r of rows) {
        const main = r.querySelector('.activity-main');
        if (!main) continue;
        const style = getComputedStyle(r);
        const inner = r.getBoundingClientRect().height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - 2;
        if (main.scrollHeight > inner + 1) {
          overflowing.push({ content: Math.round(main.scrollHeight), box: Math.round(inner) });
        }
        const title = r.querySelector('.activity-title');
        if (title && title.getBoundingClientRect().height > 24) wrapped += 1;
      }
      return {
        rows: rows.length,
        overflowing,
        // A desktop row is one title line over one meta line, like a commit
        // row: a title that wraps would be clipped by the compact row.
        wrappedTitles: wrapped,
        rowHeight: rows[0] ? Math.round(rows[0].getBoundingClientRect().height) : 0,
        ratio: total > 0 ? cols.map((c) => Math.round((c / total) * 100)) : [],
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // The selected event (#768). A wide screen opens the detail on the newest
  // row, above the overview, pinned so a reload cannot swap it; a click pins
  // another row, a second click on the pinned row closes it, and "follow
  // latest" is the viewer's choice.
  // The feed's two newest rows are the sample's comments: an issue comment,
  // whose words the board shows nowhere and so are not quoted, then a review
  // comment, whose words the Reviews page already shows and are.
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1080, deviceScaleFactor: 1, mobile: false });
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
  await sleep(300);
  await waitHtml("document.querySelector('.activity-detail')");
  const activityDetailProbe = async () =>
    (await send("Runtime.evaluate", {
      expression: `(() => {
        const d = document.querySelector('.activity-detail');
        const sel = document.querySelector('.activity-row-selected');
        const overview = document.querySelector('.activity-overview, .activity-heatmap');
        return {
          present: !!d,
          title: d?.querySelector('.activity-detail-title')?.textContent?.trim() || '',
          following: !!d?.querySelector('.live-mode-following'),
          excerpt: d?.querySelector('.activity-detail-excerpt blockquote')?.textContent?.trim() || '',
          caption: d?.querySelector('.activity-detail-excerpt figcaption')?.textContent?.trim() || '',
          target: d?.querySelector('.activity-detail-target dd')?.textContent?.trim() || '',
          on: d?.querySelector('.activity-detail-path')?.textContent?.trim() || '',
          related: d ? d.querySelectorAll('.activity-detail-related-row').length : 0,
          labels: d ? d.querySelectorAll('.activity-detail-labels > *').length : 0,
          selectedTitle: sel?.querySelector('.activity-title')?.textContent?.trim() || '',
          selectedCurrent: sel?.getAttribute('aria-current') || '',
          selectedCount: document.querySelectorAll('.activity-row-selected').length,
          rowTitles: [...document.querySelectorAll('.activity-row .activity-title')].slice(0, 2).map((el) => el.textContent.trim()),
          aboveOverview: !!d && !!overview && d.getBoundingClientRect().bottom <= overview.getBoundingClientRect().top + 1,
        };
      })()`,
      returnByValue: true,
    })).result.value || {};
  const activityDetailFollowing = await activityDetailProbe();
  await send("Runtime.evaluate", { expression: "document.querySelectorAll('.activity-row')[1]?.click()" });
  await waitValue("document.querySelector('.activity-detail .activity-detail-excerpt') ? true : null");
  const activityDetailPinned = await activityDetailProbe();
  await send("Runtime.evaluate", { expression: "document.querySelector('.activity-row-selected')?.click()" });
  await waitValue("document.querySelector('.activity-detail') ? null : true");
  const activityDetailClosed = await activityDetailProbe();
  await send("Runtime.evaluate", { expression: "document.querySelectorAll('.activity-row')[2]?.click()" });
  await waitValue("document.querySelector('.activity-detail .live-mode-release') ? true : null");
  await send("Runtime.evaluate", { expression: "document.querySelector('.activity-detail .live-mode-release')?.click()" });
  await waitValue("document.querySelector('.activity-detail .live-mode-following') ? true : null");
  const activityDetailRefollowed = await activityDetailProbe();
  // The keyboard reaches the pane too: Enter on a focused row pins it, and
  // Enter on a link inside a row is the link's, not the row's.
  const activityKeyboard = (await send("Runtime.evaluate", {
    expression: `(() => {
      const rows = document.querySelectorAll('.activity-row');
      const press = (el) => el?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      rows[3]?.focus();
      press(rows[3]);
      return { focused: document.activeElement === rows[3], tabIndex: rows[3]?.tabIndex ?? null };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await waitValue("document.querySelector('.activity-row-selected') === document.querySelectorAll('.activity-row')[3] ? true : null");
  const activityKeyboardPinned = await activityDetailProbe();
  await send("Runtime.evaluate", {
    expression: "document.querySelectorAll('.activity-row')[4]?.querySelector('.activity-title')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))",
  });
  await sleep(120);
  const activityKeyboardLink = await activityDetailProbe();

  // On a phone a row opens the event as a route-backed reader over the page;
  // its Back control closes the reader and the flag together.
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
  await sleep(300);
  await waitHtml("document.querySelector('.activity-row')");
  const activityReaderBefore = (await send("Runtime.evaluate", {
    expression: "({ reader: !!document.querySelector('.activity-reader'), detail: !!document.querySelector('.activity-detail') })",
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelectorAll('.activity-row')[1]?.click()" });
  await waitValue("location.hash.includes('activityDetail=1') && document.querySelector('.activity-reader .activity-detail') ? true : null");
  const activityReaderOpen = (await send("Runtime.evaluate", {
    expression: `(() => {
      const reader = document.querySelector('.activity-reader');
      const rect = reader?.getBoundingClientRect();
      return {
        hash: location.hash,
        reader: !!reader,
        coversViewport: !!rect && rect.width >= window.innerWidth - 1 && rect.height >= window.innerHeight - 1,
        excerpt: reader?.querySelector('.activity-detail-excerpt blockquote')?.textContent?.trim() || '',
        nav: reader?.querySelector('.commit-detail-nav')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
        overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelector('.activity-reader .commit-mobile-back')?.click()" });
  await waitValue("!location.hash.includes('activityDetail=1') && !document.querySelector('.activity-reader') ? true : null");
  const activityReaderClosed = (await send("Runtime.evaluate", {
    expression: "({ hash: location.hash, reader: !!document.querySelector('.activity-reader'), rows: document.querySelectorAll('.activity-row').length })",
    returnByValue: true,
  })).result.value || {};
  // Leaving the reader tier with the reader open (a phone rotated, a window
  // widened) drops the reader and its route flag, and the wide page shows the
  // same event in its pane.
  await send("Runtime.evaluate", { expression: "document.querySelectorAll('.activity-row')[1]?.click()" });
  await waitValue("location.hash.includes('activityDetail=1') && document.querySelector('.activity-reader') ? true : null");
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1080, deviceScaleFactor: 1, mobile: false });
  await waitValue("!location.hash.includes('activityDetail=1') && !document.querySelector('.activity-reader') && document.querySelector('.activity-detail') ? true : null");
  const activityReaderWidened = (await send("Runtime.evaluate", {
    expression: "({ hash: location.hash, reader: !!document.querySelector('.activity-reader'), pane: document.querySelector('.activity-detail .activity-detail-title')?.textContent?.trim() || '' })",
    returnByValue: true,
  })).result.value || {};
  // The Activity pane tiers (#768): the Commits page's two tiers, with the
  // overview's panes in the middle column and the who / where / what tables in
  // the rail. Measured at the wide tier and at a 14" laptop.
  const activityPanes = [];
  const activityRankNameFits = [];
  for (const vp of [{ name: "wide", width: 2560, height: 1440 }, { name: "stack", width: 1512, height: 945 }, { name: "stack", width: 1800, height: 1169 }]) {
    await send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false });
    await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
    await sleep(400);
    await waitHtml("document.querySelector('.activity-overview') && document.querySelector('.activity-panes-rail')");
    const r = (await send("Runtime.evaluate", {
      expression: `(() => {
        const overview = document.querySelector('.activity-overview');
        const rail = document.querySelector('.activity-panes-rail');
        const titles = (el) => el ? [...el.querySelectorAll('.rail-block-title')].map((t) => (t.textContent || '').trim()) : [];
        const block = (el, title) => el ? [...el.querySelectorAll('.rail-block')].find((b) => (b.querySelector('.rail-block-title')?.textContent || '').trim() === title) : null;
        const who = block(rail, 'Who');
        const where = block(rail, 'Where');
        const wideBlocks = [...(rail?.children || [])].filter((c) => c.classList.contains('rail-block'));
        return {
          layout: document.querySelector('.activity-layout')?.dataset.panes || '',
          overviewPanes: overview?.dataset.panes || '',
          overviewTitles: titles(overview),
          tiles: overview ? overview.querySelectorAll('.hm-summary > div').length : 0,
          railTitles: titles(rail),
          whoRows: who ? who.querySelectorAll('.live-rank-item').length : 0,
          whoSparks: who ? who.querySelectorAll('.rank-spark').length : 0,
          whoShare: who ? /\\d+%|<1%/.test(who.querySelector('.live-rank-extra')?.textContent || '') : false,
          whereRows: where ? where.querySelectorAll('.live-rank-item').length : 0,
          whereSparks: where ? where.querySelectorAll('.rank-spark').length : 0,
          railColumns: new Set(wideBlocks.map((b) => Math.round(b.getBoundingClientRect().left))).size,
          busiestRows: overview ? overview.querySelectorAll('.activity-busiest-row').length : 0,
          verdictRows: overview ? overview.querySelectorAll('.activity-verdict-row').length : 0,
          punchCells: overview ? overview.querySelectorAll('.punch-cell').length : 0,
          stackOptions: overview ? [...overview.querySelectorAll('.pane-seg-option')].map((b) => b.textContent.trim()) : [],
          overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
          // The detail opens by default; it must leave the overview visible and
          // stay inside the middle column.
          overviewHeight: overview ? Math.round(overview.clientHeight) : 0,
          detailInside: (() => {
            const detail = document.querySelector('.activity-detail');
            const column = document.querySelector('.activity-context');
            return !detail || !column || detail.getBoundingClientRect().bottom <= column.getBoundingClientRect().bottom + 1;
          })(),
          railSideways: rail ? Math.max(0, rail.scrollWidth - rail.clientWidth) : -1,
          overviewSideways: overview ? Math.max(0, overview.scrollWidth - overview.clientWidth) : -1,
        };
      })()`,
      returnByValue: true,
    })).result.value || {};
    activityPanes.push({ viewport: vp.name, width: vp.width, height: vp.height, ...r });
    if (vp.width === 1512 || vp.width === 1800) {
      await send("Runtime.evaluate", { expression: "document.activeElement?.blur()" });
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1490, y: 10 });
      await sleep(100);
      const rankNameFit = (await send("Runtime.evaluate", {
        expression: `(() => {
          const blocks = [...document.querySelectorAll('.activity-panes-rail .rail-block')];
          const block = (title) => blocks.find((b) => (b.querySelector('.rail-block-title')?.textContent || '').trim() === title);
          const cases = [
            ['Who', '.activity-rank-actor-name', 'long_login_name_820'],
            ['Where', '.live-rank-name', 'organization/repository-with-a-long-name'],
            ['Branches', '.live-rank-name', 'feature/branch-name-that-keeps-going'],
          ];
          const rows = cases.map(([title, selector, label]) => {
            const row = block(title)?.querySelector('.live-rank-item');
            const name = row?.querySelector(selector);
            const extra = row?.querySelector('.live-rank-extra');
            const bar = row?.querySelector('.live-rank-bar-cell');
            if (!row || !name || !extra || !bar) return { title, missing: true };
            const before = { height: row.getBoundingClientRect().height, extraLeft: extra.getBoundingClientRect().left };
            const productionTitle = name.getAttribute('title');
            const productionAccessibleLabel = row.getAttribute('aria-label') || row.querySelector('[aria-label]')?.getAttribute('aria-label') || '';
            name.textContent = label;
            row.dataset.nameTip = "none";
            const rowRect = row.getBoundingClientRect();
            const nameRect = name.getBoundingClientRect();
            const extraRect = extra.getBoundingClientRect();
            const barRect = bar.getBoundingClientRect();
            return {
              title, label, titleText: productionTitle,
              accessibleLabel: productionAccessibleLabel,
              titleMatchesAccessibleLabel: Boolean(productionTitle && productionAccessibleLabel.startsWith(productionTitle + ' · ')),
              clipped: name.scrollWidth > name.clientWidth + 1,
              rowHeight: rowRect.height, beforeRowHeight: before.height,
              nameInsideRow: nameRect.left >= rowRect.left - 1 && nameRect.right <= rowRect.right + 1,
              nameBeforeBar: nameRect.right <= barRect.left + 1,
              extraStable: Math.abs(extraRect.left - before.extraLeft) < 1,
              extraInsideRow: extraRect.right <= rowRect.right + 1,
              rowOverflow: row.scrollWidth <= row.clientWidth + 1,
            };
          });
          return { rows, railOverflow: Math.max(0, document.querySelector('.activity-panes-rail').scrollWidth - document.querySelector('.activity-panes-rail').clientWidth) };
        })()`,
        returnByValue: true,
      })).result.value || null;
      activityRankNameFits.push({ viewport: vp.name, width: vp.width, height: vp.height, ...rankNameFit });
      if (process.env.SYMPHONY_BOARD_SMOKE_SHOTS) {
        const shot = await send("Page.captureScreenshot", { format: "png" });
        const { writeFileSync, mkdirSync } = await import("node:fs");
        mkdirSync(process.env.SYMPHONY_BOARD_SMOKE_SHOTS, { recursive: true });
        writeFileSync(join(process.env.SYMPHONY_BOARD_SMOKE_SHOTS, `activity-rank-names-${vp.width}x${vp.height}.png`), Buffer.from(shot.data, "base64"));
      }
      console.log("activity rank name fit:", JSON.stringify(activityRankNameFits.at(-1)));
    }
  }
  // Rank-row hover in the stack tier (#775), at 2048px: a 13" to 27" desktop
  // window, the width the maintainer reviewed at. A row's name tip repeated a
  // label that was fully visible, hung over the NEXT row ("committed" hid
  // "reviewed"), and the hover rule for the vertical layout's count tooltip
  // moved the count column half its width to the left. Hovered with real
  // pointer events, since :hover is the whole question.
  await send("Emulation.setDeviceMetricsOverride", { width: 2048, height: 1152, deviceScaleFactor: 1, mobile: false });
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
  await sleep(400);
  await waitHtml("document.querySelector('.activity-layout[data-panes=\"stack\"] .activity-panes-rail .live-rank-item')");
  const rankHoverProbe = (title, pick) => `(() => {
    const block = [...document.querySelectorAll('.activity-panes-rail .rail-block')].find((b) => (b.querySelector('.rail-block-title')?.textContent || '').trim() === ${JSON.stringify(title)});
    const rows = block ? [...block.querySelectorAll('.live-rank-item')] : [];
    const row = rows.find(${pick});
    if (!row) return null;
    row.scrollIntoView({ block: 'center' });
    const index = rows.indexOf(row);
    const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width }; };
    const bar = row.querySelector('.live-rank-bar-cell');
    const b = bar.getBoundingClientRect();
    return {
      index,
      label: row.querySelector('.live-rank-footer')?.textContent || '',
      x: b.left + 4, y: b.top + b.height / 2,
      row: rect(row),
      next: rect(rows[index + 1]),
      count: rect(row.querySelector('.live-rank-tooltip')),
      extra: rect(row.querySelector('.live-rank-extra')),
    };
  })()`;
  const rankHoverRead = (title, index) => `(() => {
    const block = [...document.querySelectorAll('.activity-panes-rail .rail-block')].find((b) => (b.querySelector('.rail-block-title')?.textContent || '').trim() === ${JSON.stringify(title)});
    const row = block ? block.querySelectorAll('.live-rank-item')[${index}] : null;
    const tip = row?.querySelector('.rank-name-tip');
    const style = tip ? getComputedStyle(tip) : null;
    const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width }; };
    return {
      hovered: !!row && row.matches(':hover'),
      tipVisible: !!style && style.visibility !== 'hidden' && Number(style.opacity) > 0,
      tipText: (tip?.textContent || '').trim(),
      tip: rect(tip),
      count: rect(row?.querySelector('.live-rank-tooltip')),
      extra: rect(row?.querySelector('.live-rank-extra')),
    };
  })()`;
  const rankHover = {};
  for (const [name, title, pick] of [
    // A filter row whose name fits: its tip says what a click does, in place.
    ["filterRow", "What", "(r) => true"],
    // A read-only row whose name fits: nothing to add, so no tip.
    ["plainRow", "Branches", "(r) => { const n = r.querySelector('.live-rank-name'); return n && n.scrollWidth <= n.clientWidth + 1 && n.scrollHeight <= n.clientHeight + 1; }"],
    // A read-only row whose name is cut: the tip is the only way to read it.
    ["clippedRow", "Branches", "(r) => { const n = r.querySelector('.live-rank-name'); return n && (n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1); }"],
  ]) {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
    await sleep(150);
    const before = (await send("Runtime.evaluate", { expression: rankHoverProbe(title, pick), returnByValue: true })).result.value;
    if (!before) {
      rankHover[name] = { missing: true };
      continue;
    }
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: before.x, y: before.y });
    await sleep(200);
    const after = (await send("Runtime.evaluate", { expression: rankHoverRead(title, before.index), returnByValue: true })).result.value || {};
    const moved = (a, b) => (!a && !b ? 0 : !a || !b ? 99 : Math.max(Math.abs(a.left - b.left), Math.abs(a.top - b.top), Math.abs(a.width - b.width)));
    rankHover[name] = {
      index: before.index,
      label: before.label,
      hovered: after.hovered,
      tipVisible: after.tipVisible,
      tipText: after.tipText,
      countMoved: moved(before.count, after.count),
      extraMoved: moved(before.extra, after.extra),
      // Inside its own row: not over the next one, nor hanging under the pane.
      tipInRow: !after.tip || (after.tip.top >= before.row.top - 1 && after.tip.bottom <= before.row.bottom + 1 && after.tip.right <= before.row.right + 1),
      tipOverNext: !!after.tip && !!before.next && after.tipVisible && after.tip.bottom > before.next.top + 1,
    };
  }
  // A long branch name near the viewport bottom must keep its full CSS tip
  // inside a small viewport. The Commits rail remains mounted at phone width;
  // use its real focus handler and a branch-shaped long label for the fixture.
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  await send("Emulation.setDeviceMetricsOverride", { width: 412, height: 900, deviceScaleFactor: 1, mobile: false });
  await waitHtml("document.querySelector('.commits-rail .live-rank-item .live-rank-name')");
  const smokeBranchLabel = "feature/very-long-branch-name-for-viewport-tooltip-regression";
  const phoneRankName = (await send("Runtime.evaluate", {
    expression: `(async () => {
      const block = [...document.querySelectorAll('.commits-rail .rail-block')].find((candidate) => (candidate.querySelector('.rail-block-title')?.textContent || '').trim() === 'Top branches');
      const row = [...(block?.querySelectorAll('.live-rank-item') || [])].find((candidate) => candidate.querySelector('.live-rank-name'));
      const name = row?.querySelector('.live-rank-name');
      const tip = row?.querySelector('.rank-name-tip');
      const tipLabel = tip?.querySelector('.live-rank-name');
      const button = row?.querySelector('.live-rank-item-action');
      const bar = row?.querySelector('.live-rank-bar-cell');
      const count = row?.querySelector('.live-rank-tooltip');
      if (!row || !name || !tip || !tipLabel || !button || !bar || !count) return { found: false };
      const originalName = name.textContent;
      const originalTip = tip.innerHTML;
      const originalArmed = row.dataset.nameTip;
      const footer = name.closest('.live-rank-footer');
      const entityMenu = name.closest('.rank-entity-menu');
      const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
      const layout = () => ({ row: box(row), footer: box(footer), entityMenu: box(entityMenu), bar: box(bar), count: box(count) });
      row.dataset.nameTip = 'none';
      name.focus({ preventScroll: true });
      await new Promise((resolve) => setTimeout(resolve, 120));
      const before = layout();
      name.blur();
      name.textContent = ${JSON.stringify(smokeBranchLabel)};
      // Keep the real link/menu supplied by RankEntityLabel. Replacing the
      // tooltip's textContent would remove the production child whose label
      // must remain readable inside the full-name tip.
      tipLabel.textContent = ${JSON.stringify(smokeBranchLabel)};
      row.dataset.nameTip = 'none';
      name.focus({ preventScroll: true });
      await new Promise((resolve) => setTimeout(resolve, 120));
      const after = layout();
      const style = getComputedStyle(name);
      const tipStyle = getComputedStyle(tip);
      const tipLabelStyle = getComputedStyle(tipLabel);
      const footerStyle = getComputedStyle(footer);
      const rowStyle = getComputedStyle(row);
      const visible = getComputedStyle(tip).visibility === 'visible';
      const stable = ['row', 'bar', 'count'].every((key) =>
        ['left', 'top', 'right', 'bottom', 'width', 'height'].every((edge) => Math.abs(before[key][edge] - after[key][edge]) < 1)
      );
      const nameRect = box(name);
      const rowRect = box(row);
      const result = {
        found: true,
        label: name.textContent,
        tipText: tip.textContent,
        tipLabelText: tipLabel.textContent,
        tipLabelTagName: tipLabel.tagName,
        tipLabelPreserved: tip.contains(tipLabel),
        tipVisibleOnFocus: visible,
        armed: row.dataset.nameTip,
        clipped: name.scrollWidth > name.clientWidth + 1,
        clientWidth: name.clientWidth,
        scrollWidth: name.scrollWidth,
        whiteSpace: style.whiteSpace,
        textOverflow: style.textOverflow,
        overflow: style.overflow,
        tipWhiteSpace: tipStyle.whiteSpace,
        tipTextOverflow: tipStyle.textOverflow,
        tipOverflow: tipStyle.overflow,
        tipFullyReadable: tip.scrollWidth <= tip.clientWidth + 1 && tip.scrollHeight <= tip.clientHeight + 1,
        tipLabelWhiteSpace: tipLabelStyle.whiteSpace,
        tipLabelTextOverflow: tipLabelStyle.textOverflow,
        tipLabelOverflow: tipLabelStyle.overflow,
        tipLabelFullyReadable: tipLabel.scrollWidth <= tipLabel.clientWidth + 1 && tipLabel.scrollHeight <= tipLabel.clientHeight + 1,
        tipLabelClientWidth: tipLabel.clientWidth,
        tipLabelScrollWidth: tipLabel.scrollWidth,
        tipClientWidth: tip.clientWidth,
        tipScrollWidth: tip.scrollWidth,
        activeElementMatchesName: document.activeElement === name,
        rowFocusWithin: row.matches(':focus-within'),
        tipOpacity: getComputedStyle(tip).opacity,
        tipVisibility: getComputedStyle(tip).visibility,
        viewportWidth: document.documentElement.clientWidth,
        phoneMediaMatches: window.matchMedia('(max-width: 760px)').matches,
        footerPosition: footerStyle.position,
        footerWidth: footerStyle.width,
        footerLeft: footerStyle.left,
        footerRight: footerStyle.right,
        footerGridColumns: footerStyle.gridTemplateColumns,
        rowGridColumns: rowStyle.gridTemplateColumns,
        nameInsideRow: nameRect.left >= rowRect.left - 1 && nameRect.right <= rowRect.right + 1,
        rowHeight: after.row.height,
        rowHeightBefore: before.row.height,
        columnsAndRowStable: stable,
        layoutBefore: before,
        layoutAfter: after,
      };
      name.blur();
      name.textContent = originalName;
      tip.innerHTML = originalTip;
      if (originalArmed === undefined) delete row.dataset.nameTip;
      else row.dataset.nameTip = originalArmed;
      return result;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  })).result.value || {};
  console.log("phone rank name fit:", JSON.stringify(phoneRankName));
  const bottomNameTip = (await send("Runtime.evaluate", {
    expression: "(() => { const block = [...document.querySelectorAll('.commits-rail .rail-block')].find((candidate) => (candidate.querySelector('.rail-block-title')?.textContent || '').trim() === 'Top branches'); const row = [...(block?.querySelectorAll('.live-rank-item') || [])].find((candidate) => candidate.querySelector('.live-rank-name')); const name = row?.querySelector('.live-rank-name'); const tip = row?.querySelector('.rank-name-tip'); const tipLabel = tip?.querySelector('.live-rank-name'); const button = row?.querySelector('.live-rank-item-action'); if (!row || !name || !tip || !tipLabel || !button) return { found: false }; row.id = 'smoke-bottom-name-tip'; row.dataset.nameTip = 'none'; name.textContent = 'feature/very-long-branch-name-for-viewport-tooltip-regression'; tipLabel.textContent = 'feature/very-long-branch-name-for-viewport-tooltip-regression'; name.style.maxWidth = '100px'; row.style.position = 'fixed'; row.style.left = '12px'; row.style.top = '858px'; row.style.width = '280px'; row.style.height = '28px'; row.style.display = 'flex'; row.style.alignItems = 'center'; tip.style.top = ''; tip.style.bottom = ''; return { found: true, truncated: name.scrollWidth > name.clientWidth + 1, text: tipLabel.textContent, tipLabelPreserved: tip.contains(tipLabel) }; })()",
    returnByValue: true,
  })).result.value || {};
  bottomNameTip.beforeFix = (await send("Runtime.evaluate", {
    expression: `(() => { const row = document.querySelector('#smoke-bottom-name-tip'); const tip = row?.querySelector('.rank-name-tip'); const button = row?.querySelector('.live-rank-item-action'); const r = tip?.getBoundingClientRect(); const beforeFix = r ? { top: r.top, bottom: r.bottom } : null; button?.focus(); return beforeFix; })()`,
    returnByValue: true,
  })).result.value;
  await sleep(120);
  bottomNameTip.tipFirstEntry = (await send("Runtime.evaluate", {
    expression: `(() => { const row = document.querySelector('#smoke-bottom-name-tip'); const tip = row?.querySelector('.rank-name-tip'); const button = row?.querySelector('.live-rank-item-action'); const r = tip?.getBoundingClientRect(); return r ? { top: r.top, bottom: r.bottom, visible: getComputedStyle(tip).visibility === 'visible', armed: row.dataset.nameTip, focused: document.activeElement === button } : null; })()`,
    returnByValue: true,
  })).result.value;
  await send("Runtime.evaluate", { expression: "document.querySelector('#smoke-bottom-name-tip .live-rank-item-action')?.blur()" });
  await send("Runtime.evaluate", { expression: "document.querySelector('#smoke-bottom-name-tip .live-rank-item-action')?.focus()" });
  await sleep(120);
  bottomNameTip.tipSecondEntry = (await send("Runtime.evaluate", {
    expression: `(() => { const row = document.querySelector('#smoke-bottom-name-tip'); const tip = row?.querySelector('.rank-name-tip'); const button = row?.querySelector('.live-rank-item-action'); const r = tip?.getBoundingClientRect(); return r ? { top: r.top, bottom: r.bottom, visible: getComputedStyle(tip).visibility === 'visible', armed: row.dataset.nameTip, focused: document.activeElement === button } : null; })()`,
    returnByValue: true,
  })).result.value;
  if (process.env.SYMPHONY_BOARD_SMOKE_SHOTS) {
    await send("Runtime.evaluate", {
      expression: `(() => {
        const row = document.querySelector('#smoke-bottom-name-tip');
        if (!row) return false;
        for (const child of document.body.children) child.style.visibility = 'hidden';
        row.style.visibility = 'visible';
        return true;
      })()`,
      returnByValue: true,
    });
    const shot = await send("Page.captureScreenshot", { format: "png" });
    const { writeFileSync, mkdirSync } = await import("node:fs");
    mkdirSync(process.env.SYMPHONY_BOARD_SMOKE_SHOTS, { recursive: true });
    writeFileSync(join(process.env.SYMPHONY_BOARD_SMOKE_SHOTS, "rank-name-tooltip-412x900.png"), Buffer.from(shot.data, "base64"));
    await send("Runtime.evaluate", { expression: "for (const child of document.body.children) child.style.visibility = ''; document.querySelector('#smoke-bottom-name-tip').style.visibility = '';" });
  }
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity?tab=overview'" });
  // The Overview's "Top repos by events" list follows the same name-tip rule
  // (#923). The list is narrowed until the real first name clips, so the tip is
  // read with the text production gave it.
  await waitHtml("document.querySelector('.hm-top-repos li .hm-range-repo-name')");
  const topRepoTip = (await send("Runtime.evaluate", {
    expression: `(async () => {
      const list = document.querySelector('.hm-top-repos ol');
      const row = list?.querySelector('li');
      const name = row?.querySelector('.hm-range-repo-name');
      if (!row || !name) return { found: false };
      const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
      const visible = () => { const tip = row.querySelector('.rank-name-tip'); return !!tip && getComputedStyle(tip).visibility === 'visible'; };
      const clips = () => name.scrollWidth > name.clientWidth + 1;
      const boxes = () => [row, ...row.children, name].map((el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; });
      const fits = !clips();
      name.focus();
      await settle();
      const visibleWhenFits = visible();
      name.blur();
      list.style.width = '120px';
      row.scrollIntoView({ block: 'center' });
      await settle();
      const before = boxes();
      name.focus({ preventScroll: true });
      await settle();
      const after = boxes();
      const tip = row.querySelector('.rank-name-tip');
      const r = tip?.getBoundingClientRect();
      return {
        found: true,
        fits,
        visibleWhenFits,
        clipped: clips(),
        focused: document.activeElement === name,
        link: name.matches('a[href][target="_blank"]'),
        fullName: name.textContent,
        tipText: tip?.textContent ?? null,
        visibleOnFocus: visible(),
        readable: !!tip && tip.scrollWidth <= tip.clientWidth + 1 && tip.scrollHeight <= tip.clientHeight + 1,
        insideViewport: !!r && r.left >= 0 && r.right <= document.documentElement.clientWidth && r.top >= 0 && r.bottom <= document.documentElement.clientHeight,
        clearOfName: !!r && (r.top >= name.getBoundingClientRect().bottom || r.bottom <= name.getBoundingClientRect().top),
        rowStable: before.every((box, i) => box.every((edge, j) => Math.abs(edge - after[i][j]) < 1)),
      };
    })()`,
    awaitPromise: true,
    returnByValue: true,
  })).result.value || {};
  if (process.env.SYMPHONY_BOARD_SMOKE_SHOTS) {
    const shot = await send("Page.captureScreenshot", { format: "png" });
    const { writeFileSync, mkdirSync } = await import("node:fs");
    mkdirSync(process.env.SYMPHONY_BOARD_SMOKE_SHOTS, { recursive: true });
    writeFileSync(join(process.env.SYMPHONY_BOARD_SMOKE_SHOTS, "top-repos-name-tooltip-412x900.png"), Buffer.from(shot.data, "base64"));
  }
  await send("Runtime.evaluate", { expression: "document.activeElement?.blur(); document.querySelector('.hm-top-repos ol')?.style.removeProperty('width')" });
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
  await send("Emulation.setDeviceMetricsOverride", { width: 2048, height: 1152, deviceScaleFactor: 1, mobile: false });
  await sleep(250);
  // A list cut at its row limit offers the rest. The fixture's lists all fit,
  // so none may offer anything.
  const rankMore = (await send("Runtime.evaluate", {
    expression: `[...document.querySelectorAll('.activity-panes-rail .rail-block')].map((b) => ({ title: (b.querySelector('.rail-block-title')?.textContent || '').trim(), rows: b.querySelectorAll('.live-rank-item').length, more: !!b.querySelector('.rank-more') }))`,
    returnByValue: true,
  })).result.value || [];

  // Interactions, at the wide tier: the per-day chart re-splits, a busiest item
  // opens its newest event, and a Where row toggles the repo facet.
  await send("Emulation.setDeviceMetricsOverride", { width: 2560, height: 1440, deviceScaleFactor: 1, mobile: false });
  await send("Runtime.evaluate", { expression: "location.hash = '#/activity'" });
  await sleep(400);
  await waitHtml("document.querySelector('.activity-overview .activity-busiest-row')");
  const activityPanesActs = (await send("Runtime.evaluate", {
    expression: `(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const legend = () => [...document.querySelectorAll('.activity-overview .stack-legend-item')].map((li) => li.firstChild?.nextSibling?.textContent || li.textContent).join('|');
      const before = legend();
      [...document.querySelectorAll('.activity-overview .pane-seg-option')].find((b) => b.textContent.trim() === 'actor')?.click();
      await wait(150);
      const actorPressed = [...document.querySelectorAll('.activity-overview .pane-seg-option')].find((b) => b.textContent.trim() === 'actor')?.getAttribute('aria-pressed');
      const after = legend();
      const row = document.querySelectorAll('.activity-overview .activity-busiest-row')[1];
      const label = row?.querySelector('.pane-row-cr-number')?.textContent?.trim() || '';
      row?.querySelector('.entity-row-select')?.click();
      await wait(200);
      const detailTitle = document.querySelector('.activity-detail .activity-detail-title')?.textContent?.trim() || '';
      // The item's newest event may be a commit that names it as its change
      // request; either way the pane names the item.
      const detailNamesItem = (document.querySelector('.activity-detail')?.textContent || '').includes(label);
      const where = [...document.querySelectorAll('.activity-panes-rail .rail-block')].find((b) => (b.querySelector('.rail-block-title')?.textContent || '').trim() === 'Where');
      const repoButton = where?.querySelector('.live-rank-item-action');
      repoButton?.click();
      await wait(250);
      const hashOn = location.hash;
      const pressed = where ? [...where.querySelectorAll('.live-rank-item-action')].some((b) => b.getAttribute('aria-pressed') === 'true') : false;
      [...document.querySelectorAll('.activity-panes-rail .rail-block')].find((b) => (b.querySelector('.rail-block-title')?.textContent || '').trim() === 'Where')?.querySelector('.live-rank-item-action[aria-pressed="true"]')?.click();
      await wait(250);
      const hashOff = location.hash;
      // A review verdict toggles the action facet with the action's own value.
      const verdict = [...document.querySelectorAll('.activity-overview .activity-verdict-row')].find((b) => b.querySelector('.activity-verdict-name')?.textContent?.trim() === 'approved');
      verdict?.click();
      await wait(250);
      const verdictHash = location.hash;
      const verdictPressed = [...document.querySelectorAll('.activity-overview .activity-verdict-row')].find((b) => b.querySelector('.activity-verdict-name')?.textContent?.trim() === 'approved')?.getAttribute('aria-pressed');
      [...document.querySelectorAll('.activity-overview .activity-verdict-row')].find((b) => b.getAttribute('aria-pressed') === 'true')?.click();
      await wait(250);
      const verdictCleared = location.hash;
      // A What row toggles the kind facet.
      const whatBlock = () => [...document.querySelectorAll('.activity-panes-rail .rail-block')].find((b) => (b.querySelector('.rail-block-title')?.textContent || '').trim() === 'What');
      whatBlock()?.querySelector('.live-rank-item-action')?.click();
      await wait(250);
      const kindHash = location.hash;
      whatBlock()?.querySelector('.live-rank-item-action[aria-pressed="true"]')?.click();
      await wait(250);
      return { before, after, actorPressed, label, detailTitle, detailNamesItem, hashOn, pressed, hashOff, verdictHash, verdictPressed, verdictCleared, kindHash, kindCleared: location.hash };
    })()`,
    awaitPromise: true,
    returnByValue: true,
  })).result.value || {};
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1080, deviceScaleFactor: 1, mobile: false });
  const paneGapPages = [
    { page: "live", hash: "#/live", ready: ".live-page", panes: [".live-pulse", ".live-split"] },
    { page: "items", hash: "#/items", ready: ".items-page", panes: [".items-split"] },
    { page: "activity", hash: "#/activity", ready: ".activity-page", panes: [".activity-layout"] },
    { page: "commits", hash: "#/commits", ready: ".commits-page", panes: [".commits-split", ".commits-rail"] },
    { page: "board", hash: "#/board", ready: ".board-lanes", panes: [".board-lanes"] },
    { page: "graph", hash: "#/graph", ready: ".graph-body", panes: [".graph-body"] },
    { page: "reviews", hash: "#/reviews", ready: ".reviews-page", panes: [".live-split"] },
    { page: "repo-analytics", hash: "#/repo-analytics", ready: ".repo-analytics-page", panes: [".repo-stat-grid"] },
  ];
  const paneGaps = [];
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1080, deviceScaleFactor: 1, mobile: false });
  for (const p of paneGapPages) {
    await send("Runtime.evaluate", { expression: `location.hash = ${JSON.stringify(p.hash)}` });
    await sleep(350);
    await waitHtml(`document.querySelector(${JSON.stringify(p.ready)})`);
    for (const sel of p.panes) {
      const g = (await send("Runtime.evaluate", {
        expression: `(() => {
          const el = document.querySelector(${JSON.stringify(sel)});
          if (!el) return null;
          const s = getComputedStyle(el);
          return { column: s.columnGap, row: s.rowGap };
        })()`,
        returnByValue: true,
      })).result.value;
      paneGaps.push({ page: p.page, sel, ...(g ?? { missing: true }) });
    }
  }
  // ...and the gap a READER sees, which is a different number whenever the left
  // pane is a scroller: the bar's width is reserved inside its own track, so the
  // last pixel the pane paints stops short of the track edge and the whitespace
  // beside it reads wider than the gap that produced it. The token check above
  // cannot see this -- the DECLARED gap was right on every one of these pages
  // while Live read 22px, Items 24px and Commits 26px.
  const paintedGaps = [];
  for (const p of [
    { page: "live", hash: "#/live", ready: ".live-page .live-split", split: ".live-split", card: ".live-feed .live-event", next: ".live-detail" },
    { page: "reviews", hash: "#/reviews", ready: ".reviews-page .live-feed .live-event", split: ".reviews-page .live-split", card: ".reviews-page .live-feed .live-event", next: ".reviews-page .live-detail" },
    { page: "items", hash: "#/items", ready: ".items-page .items-list .item-row", split: ".items-split", card: ".items-list .item-row", next: ".items-detail" },
  ]) {
    await send("Runtime.evaluate", { expression: `location.hash = ${JSON.stringify(p.hash)}` });
    await sleep(400);
    await waitHtml(`document.querySelector(${JSON.stringify(p.ready)})`);
    const g = (await send("Runtime.evaluate", {
      expression: `(() => {
        const split = document.querySelector(${JSON.stringify(p.split)});
        const card = document.querySelector(${JSON.stringify(p.card)});
        const next = document.querySelector(${JSON.stringify(p.next)});
        if (!split || !card || !next) return { found: false, hasSplit: !!split, hasCard: !!card, hasNext: !!next };
        const scroller = card.closest('.live-feed, .items-list, .commit-list, .activity-list');
        const nextRect = next.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        // Stacked tiers put the panes on separate rows; only a side-by-side
        // pair has a horizontal gap to measure.
        if (nextRect.left < cardRect.right) return { found: false, stacked: true };
        return {
          found: true,
          gap: Math.round(nextRect.left - cardRect.right),
          token: Math.round(parseFloat(getComputedStyle(split).getPropertyValue('--pane-gap')) || 0),
          gutterPx: scroller ? Math.round(scroller.offsetWidth - scroller.clientWidth) : null,
        };
      })()`,
      returnByValue: true,
    })).result.value || { found: false };
    paintedGaps.push({ page: p.page, ...g });
  }
  const paintedGapOdd = paintedGaps.filter((g) => !g.found || g.token <= 0 || Math.abs(g.gap - g.token) > 1);

  // The correction survives the list going away and coming back. Each of these
  // pages renders an empty state INSTEAD of its scroller, so the element being
  // measured mounts late; a measurement keyed on anything but the list's own
  // presence silently never runs, and the page then looks correct only after
  // some later render happens to re-measure it. Searching for a string no item
  // matches and then clearing it reproduces exactly that sequence.
  await send("Runtime.evaluate", { expression: "location.hash = '#/items'" });
  await sleep(300);
  await waitHtml("document.querySelector('.items-page .items-list .item-row')");
  const itemsGapNow = async () =>
    (await send("Runtime.evaluate", {
      expression: `(() => {
        const list = document.querySelector('.items-list');
        const card = document.querySelector('.items-list .item-row');
        const next = document.querySelector('.items-detail');
        const split = document.querySelector('.items-split');
        if (!list || !card || !next || !split) return { found: false };
        return {
          found: true,
          gap: Math.round(next.getBoundingClientRect().left - card.getBoundingClientRect().right),
          token: Math.round(parseFloat(getComputedStyle(split).getPropertyValue('--pane-gap')) || 0),
          published: getComputedStyle(list).getPropertyValue('--list-scrollbar').trim(),
          gutterPx: Math.round(list.offsetWidth - list.clientWidth),
        };
      })()`,
      returnByValue: true,
    })).result.value || { found: false };
  // The page must MOUNT with no list, which is the state where a measurement
  // keyed on anything but the list's own presence never runs at all. The search
  // token lives in the hash, so landing on a query that matches nothing gets
  // there directly -- emptying a page that is already open would leave the
  // earlier measurement standing and this would pass without testing anything.
  await send("Runtime.evaluate", { expression: "location.hash = '#/board'" });
  await sleep(250);
  await waitHtml("document.querySelector('.board-lanes')");
  await send("Runtime.evaluate", { expression: "location.hash = '#/items?q=zzz-no-item-matches-this-zzz'" });
  await sleep(350);
  await waitHtml("document.querySelector('.items-page')");
  const itemsMountedEmpty = (await send("Runtime.evaluate", {
    expression: "!!document.querySelector('.items-page') && !document.querySelector('.items-list .item-row')",
    returnByValue: true,
  })).result.value === true;
  // Same route, so ItemsPage does NOT remount -- the list simply appears.
  await send("Runtime.evaluate", { expression: "location.hash = '#/items'" });
  await sleep(350);
  await waitHtml("document.querySelector('.items-page .items-list .item-row')");
  const itemsGapAfterRemount = await itemsGapNow();

  const paneGapToken = (await send("Runtime.evaluate", {
    expression: "getComputedStyle(document.documentElement).getPropertyValue('--pane-gap').trim()",
    returnByValue: true,
  })).result.value;
  const paneGapOdd = paneGaps.filter((g) => g.missing || g.column !== paneGapToken || g.row !== paneGapToken);
  const railTwoUp = [];
  for (const page of [{ name: "commits", hash: "#/commits", rail: ".commits-rail" }, { name: "activity", hash: "#/activity", rail: ".activity-panes-rail" }]) {
    await send("Emulation.setDeviceMetricsOverride", { width: 2560, height: 1440, deviceScaleFactor: 1, mobile: false });
    await send("Runtime.evaluate", { expression: `location.hash = ${JSON.stringify(page.hash)}` });
    await sleep(400);
    await waitHtml(`document.querySelector(${JSON.stringify(page.rail)})`);
    const r = (await send("Runtime.evaluate", {
      expression: `(() => {
        const rail = document.querySelector(${JSON.stringify(page.rail)});
        if (!rail) return { found: false };
        const blocks = [...rail.querySelectorAll('.rail-block')];
        const whoBlock = blocks.find((block) =>
          (block.querySelector('.rail-block-title')?.textContent || '').trim() === 'Who'
        );
        const overflowing = [];
        const overflowingCounts = [...rail.querySelectorAll('.live-rank-tooltip')].filter((count) => {
          const rect = count.getBoundingClientRect();
          const cell = count.parentElement?.getBoundingClientRect();
          return cell && rect.right > cell.right + 2;
        }).map((count) => (count.textContent || '').trim());
        // An exact axis maximum is supported data (10,000 / 10,000). The
        // sample counts sit below their rounded axis, which can hide spillover.
        const fullBarCell = rail.querySelector('.live-rank-bar-cell');
        const fullBarCount = fullBarCell?.querySelector('.live-rank-tooltip');
        let fullBarCountOverflow = null;
        if (fullBarCell && fullBarCount) {
          const originalHeight = fullBarCell.style.getPropertyValue('--rank-h');
          const originalCount = fullBarCount.textContent;
          fullBarCell.style.setProperty('--rank-h', '100%');
          fullBarCount.textContent = '10,000';
          fullBarCountOverflow = Math.round(fullBarCount.getBoundingClientRect().right - fullBarCell.getBoundingClientRect().right);
          fullBarCell.style.setProperty('--rank-h', originalHeight);
          fullBarCount.textContent = originalCount;
        }
        for (const b of blocks) {
          for (const plot of b.querySelectorAll('.live-rank-plot, .rail-hours, .rail-daybars')) {
            // Measure the IN-FLOW children's right edge against the container's.
            //
            // Two wrong ways to do this, both tried: the container's bounding rect
            // never grows when its tracks overflow, and scrollWidth counts the
            // absolutely-positioned hover tooltips, which are opacity:0 rather
            // than removed and deliberately hang past the last bar. Only the bars
            // themselves say whether the chart fits its card.
            const bars = [...plot.children].filter((c) => getComputedStyle(c).position !== 'absolute');
            if (bars.length === 0) continue;
            const right = Math.max(...bars.map((c) => c.getBoundingClientRect().right));
            const style = getComputedStyle(plot);
            const box = plot.getBoundingClientRect().right - parseFloat(style.paddingRight || '0');
            // One pixel per child of slack: these are flex/grid rows whose
            // fractional widths each round up, so N children accumulate up to N px
            // with nothing actually spilling. A real overflow is tens of pixels.
            if (right > box + Math.max(2, bars.length)) {
              overflowing.push({
                title: (b.querySelector('.rail-block-title')?.textContent || '').trim(),
                barsRight: Math.round(right),
                boxRight: Math.round(box),
              });
            }
          }
        }
        return {
          found: true,
          railWidth: Math.round(rail.getBoundingClientRect().width),
          columns: new Set(blocks.map((block) => Math.round(block.getBoundingClientRect().left))).size,
          actorRows: whoBlock?.querySelectorAll('.live-rank-item').length || 0,
          visibleActorNames: [...(whoBlock?.querySelectorAll('.activity-rank-actor-name') || [])].filter((name) => {
            const rect = name.getBoundingClientRect();
            return (name.textContent || '').trim().length > 0 && rect.width > 0 && rect.height > 0;
          }).length,
          overflowing,
          overflowingCounts,
          fullBarCountOverflow,
          // Every text-label chart in the row layout, one entry per chart. These
          // carry an extra class (-repos, or -labels for types, branches,
          // kinds and actions) whose vertical-bar rules -- a fixed 14px bar, a
          // 34px two-line footer -- sit later in the stylesheet at the same
          // specificity as the row relayout, so they won: every row drew the
          // same 14px stub whatever its count, under a name a line above it.
          // Measured per chart, because the row relayout has to name each
          // variant to outrank it and a variant left out fails alone.
          labelCharts: [...rail.querySelectorAll('.live-rank-chart-repos, .live-rank-chart-labels')].map((chart) => ({
            title: (chart.closest('.rail-block')?.querySelector('.rail-block-title')?.textContent || '').trim(),
            bars: [...chart.querySelectorAll('.live-rank-item')].map((item) => {
              const bar = item.querySelector('.live-rank-bar')?.getBoundingClientRect();
              const name = item.querySelector('.live-rank-name')?.getBoundingClientRect();
              return {
                count: Number((item.querySelector('.live-rank-tooltip')?.textContent || '').replace(/,/g, '')),
                barPx: bar ? Math.round(bar.width) : 0,
                offCentre: bar && name ? Math.round(Math.abs((name.top + name.height / 2) - (bar.top + bar.height / 2))) : null,
              };
            }),
          })),
          // The count is a permanent column here, not a hover tip, so it has to
          // be read at a glance: 10px in the secondary ink was neither.
          countFontPx: parseFloat(getComputedStyle(rail.querySelector('.live-rank-tooltip') || rail).fontSize),
          nameFontPx: parseFloat(getComputedStyle(rail.querySelector('.live-rank-name') || rail).fontSize),
          // How much of its card the year calendar leaves empty on its right. At
          // a fixed 9px cell the grid is 609px wide whatever the card is.
          calendarSlack: (() => {
            const scroll = document.querySelector('.hm-calendar-scroll');
            const grid = scroll?.querySelector('.hm-grid');
            if (!scroll || !grid) return null;
            return Math.round(scroll.getBoundingClientRect().right - grid.getBoundingClientRect().right);
          })(),
          // A branch chip given a long name, in a row with width to spare.
          chipWidePx: (() => {
            const chip = document.querySelector('.commit-list[data-row-layout="inline"] .commit-ref-chip');
            if (!chip) return null;
            const original = chip.textContent;
            chip.textContent = 'feature/a-deliberately-long-branch-name-for-the-smoke';
            const width = Math.round(chip.getBoundingClientRect().width);
            chip.textContent = original;
            return width;
          })(),
        };
      })()`,
      returnByValue: true,
    })).result.value || { found: false };
    railTwoUp.push({ page: page.name, ...r });
  }
  // --- Commits wide panes ---------------------------------------------------
  // From COMMITS_PANES_MIN_WIDTH_PX the two supporting columns stop being one
  // stack each and lay their panes out two-up. What used to fill the spare
  // height was the CHARTS: every plot was a flex-grown box, so on a tall panel
  // seven day bars became seven 120x370px slabs that said nothing more than
  // they did at 56px. Here the charts keep a designed height and the height
  // that is left over goes to lists, which answer it with more rows.
  await send("Emulation.setDeviceMetricsOverride", { width: 2560, height: 1440, deviceScaleFactor: 1, mobile: false });
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  await sleep(500);
  await waitHtml("document.querySelector('.commits-page .commit-list .commit-row')");
  const commitsWidePanes = (await send("Runtime.evaluate", {
    expression: `(() => {
      const split = document.querySelector('.commits-split');
      const list = document.querySelector('.commit-list');
      const context = document.querySelector('.commits-context');
      const overview = document.querySelector('.commits-overview');
      const rail = document.querySelector('.commits-rail');
      if (!split || !list || !context || !overview || !rail) return { found: false };
      const rect = (el) => el.getBoundingClientRect();
      const blocks = (root) => [...root.querySelectorAll(':scope > .rail-block')];
      const titleOf = (b) => (b.querySelector('.rail-block-title, .hm-overview-head h3')?.textContent || '').trim();
      const columns = (root) => new Set(blocks(root).map((b) => Math.round(rect(b).left))).size;
      const widest = (sel) => Math.round(Math.max(0, ...[...document.querySelectorAll(sel)].map((n) => rect(n).width)));
      const block = (root, title) => blocks(root).find((b) => titleOf(b) === title);
      const rows = (root, title) => block(root, title)?.querySelectorAll('.live-rank-item').length ?? -1;
      const doc = document.documentElement;
      const authors = block(rail, 'Top authors');
      const headCells = authors ? [...authors.querySelectorAll('.rank-head > span')] : [];
      const rowCells = authors ? [...(authors.querySelector('.live-rank-item')?.querySelectorAll('.live-rank-extra > *') || [])] : [];
      // A pane whose content runs past its own right edge. None of these cards
      // clips, so a spill here lands on the pane beside it.
      const spilling = [...blocks(overview), ...blocks(rail)].filter((b) => {
        const box = rect(b).right - parseFloat(getComputedStyle(b).paddingRight);
        return [...b.querySelectorAll('.stack-col, .churn-col, .punch-cell, .live-rank-extra, .pane-row-commit')]
          .some((n) => rect(n).right > box + 2);
      }).map(titleOf);
      return {
        found: true,
        tracks: [list, context, rail].map((el) => Math.round(rect(el).width)),
        rowLayout: list.dataset.rowLayout || null,
        overviewTitles: blocks(overview).map(titleOf),
        railTitles: blocks(rail).map(titleOf),
        overviewColumns: columns(overview),
        railColumns: columns(rail),
        tiles: overview.querySelectorAll('.hm-summary > div').length,
        rhythmFacts: overview.querySelectorAll('.hm-facts > div').length,
        // The flex-grown strips this tier replaces.
        legacyStrips: overview.querySelectorAll('.rail-daybars, .rail-hours').length,
        dayColumns: overview.querySelectorAll('.stack-col').length,
        daySeries: [...overview.querySelectorAll('.stack-legend-item')].map((el) => (el.firstElementChild?.nextSibling?.textContent || '').trim()),
        dayPlotPx: Math.round(rect(overview.querySelector('.stack-cols') || overview).height),
        dayBarWidthPx: widest('.commits-overview .stack-bar'),
        dayAxis: [...overview.querySelectorAll('.commit-day-chart .rail-days-axis span')].map((el) => (el.textContent || '').trim()),
        dayScale: [...overview.querySelectorAll('.commit-day-chart .stack-yaxis > span')].map((el) => (el.textContent || '').trim()),
        churnBars: overview.querySelectorAll('.churn-add, .churn-del').length,
        churnPlotPx: Math.round(rect(overview.querySelector('.churn-cols') || overview).height),
        punchRows: overview.querySelectorAll('.punch-row-label').length,
        punchCells: overview.querySelectorAll('.punch-cell').length,
        largestRows: overview.querySelectorAll('.pane-row-commit').length,
        overviewShort: Math.round(rect(list).bottom - rect(overview).bottom),
        railShort: Math.round(rect(list).bottom - rect(rail).bottom),
        // The column BOXES have a definite height in this tier, so their edges
        // line up with the list whatever is inside them. What says the spare
        // height went to a list is the contents: the column does not scroll,
        // its lowest pane ends at its bottom edge, and the list inside that
        // pane is what scrolls.
        overviewSelfScroll: Math.round(overview.scrollHeight - overview.clientHeight),
        railSelfScroll: Math.round(rail.scrollHeight - rail.clientHeight),
        overviewPaneShort: Math.round(rect(overview).bottom - Math.max(...blocks(overview).map((b) => rect(b).bottom))),
        railPaneShort: Math.round(rect(rail).bottom - Math.max(...blocks(rail).map((b) => rect(b).bottom))),
        largestScrollsInside: (() => {
          const rows = overview.querySelector('.largest-commits .pane-rows');
          return rows ? rows.scrollHeight > rows.clientHeight + 1 : null;
        })(),
        pageOverflow: Math.round(doc.scrollHeight - doc.clientHeight),
        pageOverflowX: Math.round(doc.scrollWidth - doc.clientWidth),
        authorExtras: rowCells.length,
        // The header names the row's columns only if it sits over them. Two
        // edges, because the two columns align differently: the numbers end
        // together, and the sparkline starts where its heading starts.
        authorHeadDrift: headCells.length >= 2 && rowCells.length >= 2
          ? Math.max(
              Math.round(Math.abs(rect(headCells[headCells.length - 2]).right - rect(rowCells[rowCells.length - 2]).right)),
              Math.round(Math.abs(rect(headCells[headCells.length - 1]).left - rect(rowCells[rowCells.length - 1]).left)),
            )
          : null,
        // The same for a list that scrolls: its head is outside the scroller,
        // so a scrollbar gutter on one and not the other would shift them apart.
        repoHeadDrift: (() => {
          const repos = block(rail, 'Top repos');
          const head = repos ? [...repos.querySelectorAll('.rank-head > span')] : [];
          const cells = repos ? [...(repos.querySelector('.live-rank-item')?.querySelectorAll('.live-rank-extra > *') || [])] : [];
          return head.length && cells.length
            ? Math.round(Math.abs(rect(head[head.length - 1]).right - rect(cells[cells.length - 1]).right))
            : null;
        })(),
        repoRows: rows(rail, 'Top repos'),
        branchRows: rows(rail, 'Top branches'),
        typeRows: rows(rail, 'Commit types'),
        hotRows: rows(rail, 'Hot files'),
        spilling,
      };
    })()`,
    returnByValue: true,
  })).result.value || { found: false };
  // The split control re-cuts the same days by another dimension.
  await send("Runtime.evaluate", {
    expression: "[...document.querySelectorAll('.commits-overview .pane-seg-option')].find((b) => (b.textContent || '').trim() === 'repo')?.click()",
  });
  await sleep(200);
  const commitsWideSplitByRepo = (await send("Runtime.evaluate", {
    expression: `(() => ({
      pressed: [...document.querySelectorAll('.commits-overview .pane-seg-option[aria-pressed="true"]')].map((b) => (b.textContent || '').trim()),
      series: [...document.querySelectorAll('.commits-overview .stack-legend-item')].map((el) => (el.firstElementChild?.nextSibling?.textContent || '').trim()),
    }))()`,
    returnByValue: true,
  })).result.value || {};
  // Hot files (contract 4.9.0): the producer's file aggregate as a ranked pane,
  // a row of which narrows the whole page to the commits that touched it.
  const hotFilesProbe = `(() => {
    const pane = document.querySelector('.commits-rail .commit-where');
    const rect = (el) => el.getBoundingClientRect();
    const head = [...(pane?.querySelectorAll('.rank-head > span') || [])];
    const cells = [...(pane?.querySelector('.live-rank-item')?.querySelectorAll('.live-rank-extra > *') || [])];
    const rowsEl = [...document.querySelectorAll('.commit-list .commit-row')];
    const repoRows = [...document.querySelectorAll('.commits-rail:not(.commit-detail) > .rail-block')]
      .find((b) => (b.querySelector('.rail-block-title')?.textContent || '').trim() === 'Top repos');
    return {
      title: (pane?.querySelector('.rail-block-title')?.textContent || '').trim(),
      options: [...(pane?.querySelectorAll('.pane-seg-option') || [])].map((b) => (b.textContent || '').trim()),
      pressed: [...(pane?.querySelectorAll('.pane-seg-option[aria-pressed="true"]') || [])].map((b) => (b.textContent || '').trim()),
      meta: (pane?.querySelector('.rail-block-meta')?.textContent || '').trim(),
      rows: pane?.querySelectorAll('.live-rank-item').length ?? -1,
      selectable: pane?.querySelectorAll('.live-rank-item-action').length ?? -1,
      on: pane?.querySelectorAll('.live-rank-item-action[aria-pressed="true"]').length ?? -1,
      firstName: (pane?.querySelector('.live-rank-item .live-rank-name')?.textContent || '').trim(),
      firstBarPx: Math.round(rect(pane?.querySelector('.live-rank-bar') || document.body).width),
      // The head names the row's columns only if it sits over them.
      headDrift: head.length && cells.length ? Math.round(Math.abs(rect(head[head.length - 1]).right - rect(cells[cells.length - 1]).right)) : null,
      headLines: Math.round(rect(pane?.querySelector('.rail-block-head') || document.body).height),
      spill: [...(pane?.querySelectorAll('.live-rank-extra, .live-rank-footer') || [])].filter((n) => rect(n).right > rect(pane).right - 8).length,
      tiles: [...document.querySelectorAll('.commits-overview .hm-summary dt')].map((el) => (el.textContent || '').trim()),
      count: (document.querySelector('.commits-page .activity-head .count')?.textContent || '').trim(),
      chip: (document.querySelector('.commits-path-chip')?.textContent || '').trim(),
      listRepos: [...new Set(rowsEl.map((row) => (row.querySelector('.commit-meta-repo')?.textContent || '').trim()))],
      repoRows: repoRows?.querySelectorAll('.live-rank-item').length ?? -1,
      // The leading row of the other two facet panes, counts included: each
      // is ranked over its own source array, so each has to narrow too.
      authorTop: (document.querySelector('.commits-rail .rail-rank-chart.rank-cols-authors .live-rank-item')?.textContent || '').trim(),
      branchTop: (document.querySelector('.commits-rail .rail-rank-chart.rank-cols-branches .live-rank-item')?.textContent || '').trim(),
    };
  })()`;
  const hotFiles = (await send("Runtime.evaluate", { expression: hotFilesProbe, returnByValue: true })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelector('.commits-rail .commit-where .live-rank-item-action')?.click()" });
  await sleep(350);
  const hotFilesNarrowed = (await send("Runtime.evaluate", { expression: hotFilesProbe, returnByValue: true })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelector('.commits-path-chip')?.click()" });
  await sleep(300);
  const hotFilesCleared = (await send("Runtime.evaluate", { expression: hotFilesProbe, returnByValue: true })).result.value || {};
  // The other two views of the same pane.
  // By position, which the first assertion pins as files / dirs / scopes: the
  // expression is built from a number, not from text.
  const hotSwitch = async (index) => {
    await send("Runtime.evaluate", {
      expression: `document.querySelectorAll('.commits-rail .commit-where .pane-seg-option')[${Number(index)}]?.click()`,
    });
    await sleep(200);
    return (await send("Runtime.evaluate", { expression: hotFilesProbe, returnByValue: true })).result.value || {};
  };
  const hotDirs = await hotSwitch(1);
  const hotScopes = await hotSwitch(2);
  await hotSwitch(0);
  // Under an author filter the aggregate cannot describe the rows on screen:
  // it is pre-computed per repository and cannot be re-ranked for one person's
  // commits, so the pane falls back to scopes and offers no switch.
  await send("Runtime.evaluate", { expression: "document.querySelector('.commits-rail .rank-cols-authors .live-rank-item-action')?.click()" });
  await sleep(350);
  const hotUnderAuthor = (await send("Runtime.evaluate", { expression: hotFilesProbe, returnByValue: true })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelector('.commits-rail .rank-cols-authors .live-rank-item-action.live-rank-item-on')?.click()" });
  await sleep(350);
  // A commit's change request (contract 4.8.2): the number on its row, the
  // item in its detail, and the range regrouped by change request in a pane.
  // The fixture cycles link / none / no answer by row index, which is the last
  // number in each row's title.
  const smokeIndexOf = `const smokeIndexOf = (row) => Number(/smoke (\\d+)$/.exec((row.querySelector('.commit-message-link')?.textContent || '').trim())?.[1] ?? NaN);`;
  const commitsChangeRequests = (await send("Runtime.evaluate", {
    expression: `(() => {
      ${smokeIndexOf}
      const rowsEl = [...document.querySelectorAll('.commit-list .commit-row')];
      const chipOf = (row) => row.querySelector('.commit-cr-chip');
      const pane = document.querySelector('.commits-overview .change-requests');
      const largest = document.querySelector('.commits-overview .largest-commits');
      const paneRows = [...(pane?.querySelectorAll('.pane-row-cr') || [])];
      return {
        rows: rowsEl.length,
        // Every row the fixture linked shows a chip, and no other row does.
        linkedWithoutChip: rowsEl.filter((row) => smokeIndexOf(row) % 3 === 0 && !chipOf(row)).length,
        unlinkedWithChip: rowsEl.filter((row) => smokeIndexOf(row) % 3 !== 0 && chipOf(row)).length,
        chips: [...new Set(rowsEl.map((row) => (chipOf(row)?.textContent || '').trim()).filter(Boolean))].sort(),
        chipHrefs: [...new Set(rowsEl.map((row) => chipOf(row)?.getAttribute('href') || '').filter(Boolean))].slice(0, 2),
        tiles: [...document.querySelectorAll('.commits-overview .hm-summary dt')].map((el) => (el.textContent || '').trim()),
        paneRows: paneRows.length,
        paneFirst: (paneRows[0]?.querySelector('.pane-row-main b')?.textContent || '').trim(),
        paneMeta: (pane?.querySelector('.rail-block-meta')?.textContent || '').trim(),
        // The two lists share the column's last row, side by side.
        sameRow: !!pane && !!largest && Math.abs(pane.getBoundingClientRect().top - largest.getBoundingClientRect().top) <= 1,
        sideBySide: !!pane && !!largest && pane.getBoundingClientRect().left >= largest.getBoundingClientRect().right,
        paneSpill: paneRows.filter((row) => row.getBoundingClientRect().right > (pane?.getBoundingClientRect().right ?? 0) + 1).length,
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // The detail pane has room to tell "none" from "no answer", which a row has not.
  const commitDetailChangeRequest = async (remainder) => {
    await send("Runtime.evaluate", {
      expression: `(() => { ${smokeIndexOf} [...document.querySelectorAll('.commit-list .commit-row')].find((row) => smokeIndexOf(row) % 3 === ${remainder} && !row.classList.contains('commit-row-selected'))?.click(); })()`,
    });
    await sleep(250);
    return (await send("Runtime.evaluate", {
      expression: `(() => {
        const row = document.querySelector('.commit-detail-card .commit-detail-cr');
        return {
          hasDetail: !!document.querySelector('.commit-detail-card'),
          row: !!row,
          chip: (row?.querySelector('.commit-cr-chip')?.textContent || '').trim(),
          text: (row?.querySelector('dd')?.textContent || '').trim().slice(0, 60),
          badge: (row?.querySelector('.badge')?.textContent || '').trim(),
        };
      })()`,
      returnByValue: true,
    })).result.value || {};
  };
  const commitDetailLinked = await commitDetailChangeRequest(0);
  const commitDetailNone = await commitDetailChangeRequest(1);
  const commitDetailUnknown = await commitDetailChangeRequest(2);
  await send("Runtime.evaluate", { expression: "document.querySelector('.commit-detail .commit-detail-back')?.click()" });
  await sleep(200);
  // How the range landed (contract 4.8.1): merges are named rather than shown
  // as rows with no line counts, and the default branch is marked wherever a
  // branch is drawn.
  await send("Runtime.evaluate", {
    expression: "[...document.querySelectorAll('.commits-overview .pane-seg-option')].find((b) => (b.textContent || '').trim() === 'merge')?.click()",
  });
  await sleep(200);
  // The commits each ranked facet counts, summed over its rows. Hiding merges
  // has to reach the facet sources as well as the list, and these are what the
  // facet sources draw.
  const RAIL_SUMS = `const railSums = () => Object.fromEntries(
    [...document.querySelectorAll('.commits-rail:not(.commit-detail) > .rail-block')]
      .map((block) => [
        (block.querySelector('.rail-block-title')?.textContent || '').trim(),
        [...block.querySelectorAll('.live-rank-tooltip')].reduce((sum, el) => sum + Number((el.textContent || '0').replace(/,/g, '')), 0),
      ])
      .filter(([title]) => ['Top authors', 'Top repos', 'Top branches'].includes(title)),
  );`;
  const commitsLanding = (await send("Runtime.evaluate", {
    expression: `(() => {
      ${RAIL_SUMS}
      const rail = document.querySelector('.commits-rail:not(.commit-detail)');
      const rowsEl = [...document.querySelectorAll('.commit-list .commit-row')];
      const branches = [...(rail?.querySelectorAll(':scope > .rail-block') || [])]
        .find((b) => (b.querySelector('.rail-block-title')?.textContent || '').trim() === 'Top branches');
      const mergeRows = rowsEl.filter((row) => row.querySelector('.commit-merge-tag'));
      return {
        railSums: railSums(),
        rows: rowsEl.length,
        mergeRows: mergeRows.length,
        // A merge shows its tag INSTEAD of line counts, never beside them.
        mergeRowsWithCounts: mergeRows.filter((row) => row.querySelector('.commit-diffstat')).length,
        // ...and the fixture really does hold a merge that carries counts, or
        // the line above could not fail. Read off the row's own title: the
        // smoke index is in it, and every sixteenth row is that shape.
        mergeRowsCarryingCounts: mergeRows.filter((row) => {
          const index = Number(/smoke (\\d+)$/.exec((row.querySelector('.commit-message-link')?.textContent || '').trim())?.[1] ?? NaN);
          return Number.isFinite(index) && index % 16 === 0;
        }).length,
        defaultChips: [...new Set([...document.querySelectorAll('.commit-list .commit-ref-chip[data-default="true"]')].map((el) => (el.textContent || '').trim()))],
        tiles: [...document.querySelectorAll('.commits-overview .hm-summary dt')].map((el) => (el.textContent || '').trim()),
        splitOptions: [...document.querySelectorAll('.commits-overview .pane-seg-option')].map((b) => (b.textContent || '').trim()),
        mergeSeries: [...document.querySelectorAll('.commits-overview .stack-legend-item')].map((el) => (el.firstElementChild?.nextSibling?.textContent || '').trim()),
        branchHead: (branches?.querySelector('.rail-block-meta')?.textContent || '').trim(),
        firstBranch: (branches?.querySelector('.live-rank-item .live-rank-name')?.textContent || '').trim(),
        defaultTags: branches?.querySelectorAll('.rank-default-tag').length ?? -1,
        toggle: (document.querySelector('.commits-merge-toggle')?.getAttribute('aria-pressed')) ?? null,
        count: (document.querySelector('.commits-page .activity-head .count')?.textContent || '').trim(),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  // Hiding merges is a reading preference: the rows go from the list and from
  // every ranked facet beside it.
  await send("Runtime.evaluate", { expression: "document.querySelector('.commits-merge-toggle')?.click()" });
  await sleep(350);
  const commitsMergesHidden = (await send("Runtime.evaluate", {
    expression: `(() => { ${RAIL_SUMS} return {
      railSums: railSums(),
      mergeRows: document.querySelectorAll('.commit-list .commit-merge-tag').length,
      tiles: [...document.querySelectorAll('.commits-overview .hm-summary dt')].map((el) => (el.textContent || '').trim()),
      toggle: (document.querySelector('.commits-merge-toggle')?.getAttribute('aria-pressed')) ?? null,
      count: (document.querySelector('.commits-page .activity-head .count')?.textContent || '').trim(),
      stored: localStorage.getItem('symphony-board:commits-hide-merges'),
    }; })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelector('.commits-merge-toggle')?.click()" });
  await sleep(250);
  await send("Runtime.evaluate", {
    expression: "[...document.querySelectorAll('.commits-overview .pane-seg-option')].find((b) => (b.textContent || '').trim() === 'type')?.click()",
  });
  await sleep(150);
  // A row of Largest commits is a way INTO that commit: it pins the detail pane.
  await send("Runtime.evaluate", { expression: "document.querySelector('.commits-overview .pane-row-commit .entity-row-select')?.click()" });
  await sleep(350);
  const commitsWideLargestPin = (await send("Runtime.evaluate", {
    expression: `(() => {
      const list = document.querySelector('.commit-list');
      const overview = document.querySelector('.commits-overview');
      const context = document.querySelector('.commits-context');
      const detail = document.querySelector('.commits-context .commit-detail-card');
      const doc = document.documentElement;
      return {
        hasDetail: !!detail,
        pressedRows: document.querySelectorAll('.commits-overview .pane-row-commit .entity-row-select[aria-pressed="true"]').length,
        selectedPaint: (() => { const button = document.querySelector('.commits-overview .pane-row-commit .entity-row-select[aria-pressed="true"]'); if (!button) return false; const probe = document.createElement('span'); probe.style.backgroundColor = 'var(--selection-bg)'; button.parentElement.append(probe); const expected = getComputedStyle(probe).backgroundColor; probe.remove(); return getComputedStyle(button.parentElement).backgroundColor === expected; })(),
        // With the detail card above it the overview has less height than its
        // panes need. It scrolls inside its column; it does not squeeze them and
        // it does not push the page.
        overviewScrolls: overview ? overview.scrollHeight > overview.clientHeight + 1 : null,
        contextShort: list && context ? Math.round(list.getBoundingClientRect().bottom - context.getBoundingClientRect().bottom) : null,
        dayPlotPx: Math.round((overview?.querySelector('.stack-cols') || document.body).getBoundingClientRect().height),
        pageOverflow: Math.round(doc.scrollHeight - doc.clientHeight),
      };
    })()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "location.hash = '#/commits'" });
  await sleep(200);

  // --- Diagnostics fill-height tabs (Sync runs, Daemon log) ----------------
  // These two #/debug tabs size to the viewport and scroll INTERNALLY (the log
  // no longer caps at 420px; a short runs table no longer leaves dead space).
  // The fill height derives from the real box, so it must hold under the
  // narrower mobile .app-wide padding AND the Android safe-area insets — check a
  // desktop viewport, a phone, and a simulated bottom inset, asserting the
  // document itself never scrolls (the panel absorbs the overflow) and the
  // runs-table header stays pinned.
  const debugFillResults = [];
  const debugFillCases = [
    { name: "desktop", width: 1440, height: 900, dpr: 1, mobile: false, insetBottom: "0px" },
    { name: "phone", width: 384, height: 854, dpr: 3, mobile: true, insetBottom: "0px" },
    { name: "phone-inset", width: 384, height: 854, dpr: 3, mobile: true, insetBottom: "48px" },
  ];
  const debugFillTabs = [
    { id: "sync", scroller: ".debug-runs-wrap", sticky: true },
    { id: "log", scroller: ".debug-log", sticky: false },
  ];
  for (const c of debugFillCases) {
    await send("Emulation.setDeviceMetricsOverride", { width: c.width, height: c.height, deviceScaleFactor: c.dpr, mobile: c.mobile });
    await send("Runtime.evaluate", { expression: `document.documentElement.style.setProperty('--android-safe-area-bottom', ${JSON.stringify(c.insetBottom)})` });
    for (const tab of debugFillTabs) {
      await send("Runtime.evaluate", { expression: `location.hash = '#/debug?tab=${tab.id}'` });
      await sleep(250);
      await waitHtml(`document.querySelector(${JSON.stringify(tab.scroller)})`);
      const r = (await send("Runtime.evaluate", {
        expression: `(() => {
          const doc = document.documentElement;
          const page = document.querySelector('.debug-page-fill');
          const scroller = document.querySelector(${JSON.stringify(tab.scroller)});
          if (!page || !scroller) return { found: false };
          const pr = page.getBoundingClientRect();
          const th = ${tab.sticky} ? document.querySelector(${JSON.stringify(tab.scroller + " thead th")}) : null;
          const table = ${tab.sticky} ? document.querySelector(${JSON.stringify(tab.scroller + " table")}) : null;
          const headers = table ? [...table.querySelectorAll('thead th')].map((cell) => (cell.textContent || '').trim().toLowerCase()) : [];
          const gqlCostIndex = headers.indexOf('gql cost');
          const gqlReqIndex = headers.indexOf('gql req');
          const gqlNoCostIndex = headers.indexOf('gql no cost');
          const gqlCostValues = gqlCostIndex >= 0
            ? [...table.querySelectorAll('tbody tr')].map((row) => (row.children[gqlCostIndex]?.textContent || '').trim())
            : [];
          const gqlReqValues = gqlReqIndex >= 0
            ? [...table.querySelectorAll('tbody tr')].map((row) => (row.children[gqlReqIndex]?.textContent || '').trim())
            : [];
          const gqlNoCostValues = gqlNoCostIndex >= 0
            ? [...table.querySelectorAll('tbody tr')].map((row) => (row.children[gqlNoCostIndex]?.textContent || '').trim())
            : [];
          return {
            found: true,
            pageBottomGap: Math.round(window.innerHeight - pr.bottom),
            docOverflowY: Math.max(0, doc.scrollHeight - doc.clientHeight),
            scrollerScrolls: scroller.scrollHeight > scroller.clientHeight + 2,
            scrollerOverflowY: getComputedStyle(scroller).overflowY,
            stickyHeader: th ? getComputedStyle(th).position : 'n/a',
            syncGqlCostHeader: gqlCostIndex >= 0,
            syncGqlCostNumeric: gqlCostValues.some((value) => /^[1-9][0-9]*$/.test(value)),
            syncGqlCostNullPlaceholder: gqlCostValues.includes('—'),
            syncGqlReqHeader: gqlReqIndex >= 0,
            syncGqlReqNumeric: gqlReqValues.some((value) => /^[1-9][0-9]*$/.test(value)),
            syncGqlNoCostHeader: gqlNoCostIndex >= 0,
            syncGqlNoCostNumeric: gqlNoCostValues.some((value) => /^[0-9]+$/.test(value)),
          };
        })()`,
        returnByValue: true,
      })).result.value || { found: false };
      debugFillResults.push({ case: c.name, tab: tab.id, ...r });
    }
  }
  await send("Runtime.evaluate", { expression: "document.documentElement.style.removeProperty('--android-safe-area-bottom')" });

  await send("Emulation.clearDeviceMetricsOverride");
  // Run the mention-only focus regression in a fresh page, after the other
  // Graph range/layout probes have captured their results. The mock recasts
  // ISSUE_e's direct relation as a mention for this focused response.
  await send("Emulation.setDeviceMetricsOverride", { width: 1880, height: 1100, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/#/graph?focus=${encodeURIComponent(MENTION_ONLY_FOCUS_REF)}` });
  const mentionFocusReady = `location.hash.includes(${JSON.stringify(encodeURIComponent(MENTION_ONLY_FOCUS_REF))}) && document.querySelector('.graph-focus-load-ready') && [...document.querySelectorAll('.graph-list-card:not(.active) .glc-rel-type')].some((tag) => tag.textContent?.includes('mentions')) && [...document.querySelectorAll('.rf-edge-label')].some((label) => label.textContent?.trim() === 'mentions')`;
  await waitHtml(mentionFocusReady);
  const graphMentionFocusState = (await send("Runtime.evaluate", {
    expression: `(() => ({
      related: !!document.querySelector('.graph-list-card:not(.active) .glc-rel-type')?.textContent?.includes('mentions'),
      link: [...document.querySelectorAll('.rf-edge-label')].some((label) => label.textContent?.trim() === 'mentions'),
      toggleAbsent: !document.querySelector('.graph-type-toggles'),
    }))()`,
    returnByValue: true,
  })).result.value || {};
  await send("Runtime.evaluate", { expression: "document.querySelector('.graph-list-back')?.click()" });
  await waitHtml("document.querySelector('.graph-list-kinds') && document.querySelector('.graph-type-toggles [data-edge-type=\"mentions\"]:not(.toggle-on)')");
  const graphOverviewMentionsRestored = (await send("Runtime.evaluate", {
    expression: "!!document.querySelector('.graph-type-toggles [data-edge-type=\"mentions\"]:not(.toggle-on)')",
    returnByValue: true,
  })).result.value;

  await send("Runtime.evaluate", { expression: "document.querySelector('.graph-type-toggles [data-edge-type=\"mentions\"]')?.click()" });
  await waitHtml("document.querySelector('.graph-type-toggles [data-edge-type=\"mentions\"].toggle-on')");
  await send("Runtime.evaluate", { expression: `location.hash = '#/graph?focus=${encodeURIComponent(MENTION_ONLY_FOCUS_REF)}'` });
  await waitHtml(mentionFocusReady);
  const graphEnabledFocusToggleAbsent = (await send("Runtime.evaluate", {
    expression: "!document.querySelector('.graph-type-toggles')",
    returnByValue: true,
  })).result.value;
  await send("Runtime.evaluate", { expression: "document.querySelector('.graph-list-back')?.click()" });
  await waitHtml("document.querySelector('.graph-list-kinds') && document.querySelector('.graph-type-toggles [data-edge-type=\"mentions\"].toggle-on')");
  const graphOverviewMentionsEnabledRestored = (await send("Runtime.evaluate", {
    expression: "!!document.querySelector('.graph-type-toggles [data-edge-type=\"mentions\"].toggle-on')",
    returnByValue: true,
  })).result.value;

  // Relation type toggles: one per type in the loaded data, every type on but
  // mentions (switched on just above), and each one changes what is drawn.
  const graphOverviewState = `(() => ({
    toggles: [...document.querySelectorAll('.graph-type-toggles .toggle')].map((button) => [button.getAttribute('data-edge-type'), button.classList.contains('toggle-on')]),
    links: Number(/(\\d+) links/.exec(document.querySelector('.graph-controls > .muted')?.textContent || '')?.[1] ?? Number.NaN),
    legend: [...document.querySelectorAll('.graph-legend .graph-legend-edge')].map((entry) => entry.getAttribute('data-edge-type')),
    lifecycleKeys: [...document.querySelectorAll('.graph-legend .graph-legend-lifecycle')].map((entry) => entry.textContent?.trim()),
  }))()`;
  const graphTypeToggleStates = [];
  const readGraphOverview = async (step) => {
    await sleep(300);
    graphTypeToggleStates.push({ step, ...((await send("Runtime.evaluate", { expression: graphOverviewState, returnByValue: true })).result.value || {}) });
  };
  const clickGraphType = (type) => send("Runtime.evaluate", { expression: `document.querySelector('.graph-type-toggles [data-edge-type="${type}"]')?.click()` });
  await readGraphOverview("mentions on");
  await clickGraphType("mentions");
  await readGraphOverview("default");
  await clickGraphType("parent");
  await readGraphOverview("parent off");
  await clickGraphType("blocks");
  await readGraphOverview("parent and blocks off");
  await clickGraphType("parent");
  await clickGraphType("blocks");
  await readGraphOverview("restored");

  // The focus checks below keep the loaded range on the route, so their reloads
  // have one range from the first render on. A cold start without a route range
  // seeds it from the clock, then re-anchors it to the contract's `generated_at`
  // and loads again; the rangeless reloads at the end of the Graph checks cover
  // that path.
  const graphLoadedRange = (await send("Runtime.evaluate", {
    expression: "(/range (\\d{4}-\\d{2}-\\d{2}) to (\\d{4}-\\d{2}-\\d{2})/.exec(document.querySelector('.graph-controls > .muted')?.textContent || '') || []).slice(1)",
    returnByValue: true,
  })).result.value || [];
  const programFocusHash = `#/graph?focus=${encodeURIComponent(PROGRAM_TRACKER_REF)}&from=${graphLoadedRange[0]}&to=${graphLoadedRange[1]}`;

  // Program view: focusing the sample tracker draws its children left to right
  // in dependency order, each with its status, with the tracker as the header.
  const graphProgramRequestsBefore = graphNeighborhoodRequestUrls.length;
  await send("Runtime.evaluate", { expression: `location.hash = '${programFocusHash}'` });
  await waitHtml("document.querySelector('.graph-program-head') && document.querySelector('.graph-focus-load-ready') && document.querySelectorAll('.react-flow__node [data-program-status]').length === 3");
  const graphProgramState = `(() => {
    const tail = (ref) => (ref || '').split('|').pop();
    const nodes = [...document.querySelectorAll('.react-flow__node')].map((node) => ({
      id: tail(node.getAttribute('data-id')),
      left: Math.round(node.getBoundingClientRect().left),
      top: Math.round(node.getBoundingClientRect().top),
      status: node.querySelector('[data-program-status]')?.getAttribute('data-program-status') || null,
      marker: node.querySelector('.program-status')?.textContent?.replace(/\\s+/g, ' ').trim() || null,
      attached: !!node.querySelector('.rf-node-attached'),
      untracked: !!node.querySelector('.rf-node-untracked'),
      title: node.querySelector('.rf-node-title')?.textContent?.trim() || '',
    }));
    const head = document.querySelector('.graph-program-head');
    return {
      hash: location.hash,
      head: head?.textContent?.replace(/\\s+/g, ' ').trim() || '',
      headTitleHref: head?.querySelector('a.graph-program-title')?.getAttribute('href') || '',
      children: nodes.filter((node) => node.status).sort((a, b) => a.left - b.left),
      attached: nodes.filter((node) => node.attached).map((node) => node.id).sort(),
      nodeIds: nodes.map((node) => node.id).sort(),
      edges: document.querySelectorAll('.react-flow__edge').length,
      edgeLabels: document.querySelectorAll('.rf-edge-label').length,
      legend: [...document.querySelectorAll('.graph-legend .graph-legend-edge')].map((entry) => entry.getAttribute('data-edge-type')),
      statusKey: [...document.querySelectorAll('.graph-legend .graph-legend-status')].map((entry) => entry.textContent?.replace(/\\s+/g, ' ').trim()),
      scope: [...document.querySelectorAll('.graph-scope-controls .toggle')].map((button) => [button.getAttribute('data-focus-scope'), button.classList.contains('toggle-on')]),
      depthControls: document.querySelectorAll('.graph-depth-controls button').length,
      target: document.querySelectorAll('.rf-node-focus-marker').length,
      showing: document.querySelector('.graph-controls > .muted')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
      load: document.querySelector('.graph-focus-load')?.textContent || '',
      loadFallback: !!document.querySelector('.graph-focus-load-fallback'),
      childRelatedTitles: [...document.querySelectorAll('.react-flow__node [data-program-status] .item-metric-related')].map((chip) => chip.getAttribute('title') || ''),
    };
  })()`;
  const readGraphProgram = async () => (await send("Runtime.evaluate", { expression: graphProgramState, returnByValue: true })).result.value || {};
  const graphProgram = await readGraphProgram();
  graphProgram.requests = graphNeighborhoodRequestUrls.slice(graphProgramRequestsBefore);
  await send("Runtime.evaluate", { expression: "document.querySelector('.graph-scope-controls [data-focus-scope=\"neighborhood\"]')?.click()" });
  await waitHtml("!document.querySelector('.graph-program-head') && document.querySelector('.rf-node-focus-marker') && document.querySelector('.graph-focus-load-ready')?.textContent.includes('1/1 hops')");
  const graphProgramNeighborhood = await readGraphProgram();
  const graphProgramReloadRequestsBefore = graphNeighborhoodRequestUrls.length;
  await send("Page.reload");
  await waitHtml("!document.querySelector('.graph-program-head') && document.querySelector('.rf-node-focus-marker') && document.querySelector('.graph-focus-load-ready') && document.querySelector('.graph-scope-controls [data-focus-scope=\"neighborhood\"].toggle-on')");
  const graphProgramNeighborhoodReloaded = await readGraphProgram();
  graphProgramNeighborhoodReloaded.requests = graphNeighborhoodRequestUrls.slice(graphProgramReloadRequestsBefore);
  await send("Runtime.evaluate", { expression: "document.querySelector('.graph-scope-controls [data-focus-scope=\"program\"]')?.click()" });
  await waitHtml("document.querySelector('.graph-program-head') && document.querySelectorAll('.react-flow__node [data-program-status]').length === 3");
  const graphProgramBack = await readGraphProgram();

  // A new focus starts on its default view: activating a node from the
  // tracker's neighbourhood leaves `scope=neighborhood` behind with the old focus.
  await send("Runtime.evaluate", { expression: "document.querySelector('.graph-scope-controls [data-focus-scope=\"neighborhood\"]')?.click()" });
  await waitHtml("!document.querySelector('.graph-program-head') && document.querySelector('.rf-node-focus-marker') && /scope=neighborhood/.test(location.hash)");
  const graphRefocusFrom = (await send("Runtime.evaluate", { expression: "location.hash", returnByValue: true })).result.value || "";
  await send("Runtime.evaluate", { expression: "[...document.querySelectorAll('.react-flow__node')].find((node) => (node.getAttribute('data-id') || '').endsWith('|ISSUE_e'))?.click()" });
  await waitHtml("decodeURIComponent(location.hash).includes('focus=github:github.com|ISSUE_e') && document.querySelector('.graph-focus-load-ready')");
  const graphRefocusTo = (await send("Runtime.evaluate", { expression: "location.hash", returnByValue: true })).result.value || "";

  // Item facets do not apply to a program. `closed` matches one child only, so
  // a program read through the facet would be 1/1 with a single node.
  await send("Runtime.evaluate", { expression: "location.hash = '#/graph?istate=closed'" });
  await waitHtml("document.querySelector('.graph-list-kinds') && !document.querySelector('.graph-list-back')");
  await send("Runtime.evaluate", { expression: `location.hash = '${programFocusHash}&istate=closed'` });
  await waitHtml("document.querySelector('.graph-program-head') && document.querySelector('.graph-focus-load-ready') && document.querySelectorAll('.react-flow__node [data-program-status]').length === 3");
  const graphProgramFaceted = await readGraphProgram();
  await send("Runtime.evaluate", { expression: "location.hash = '#/graph'" });
  await waitHtml("document.querySelector('.graph-list-kinds') && !document.querySelector('.graph-list-back')");

  // An older server ignores `scope` and answers a one-hop neighbourhood, which
  // the client rejects as a program. A tracker the loaded window shows is then
  // drawn from the loaded items. (The header is the check: the canvas is fitted
  // while the request is still out, and may leave a column outside the viewport.)
  await graphNeighborhoodControl("oldServer=1");
  const graphProgramOldServerRequestsBefore = graphNeighborhoodRequestUrls.length;
  await send("Runtime.evaluate", { expression: `location.hash = '${programFocusHash}'` });
  await waitHtml("document.querySelector('.graph-program-head') && document.querySelector('.graph-focus-load-fallback') && document.querySelector('.react-flow__node [data-program-status]')");
  const graphProgramOldServer = await readGraphProgram();
  graphProgramOldServer.requests = graphNeighborhoodRequestUrls.slice(graphProgramOldServerRequestsBefore);

  // Hiding the tracker's repo takes its edges out of the loaded window (the
  // focus itself and its untracked child stay visible in a server answer), so
  // the load goes through the neighbourhood first. The older server's answer to
  // the program request is rejected after that one succeeded: the neighbourhood
  // is kept and drawn as the program, with a message that says so.
  await send("Runtime.evaluate", {
    expression: `localStorage.setItem('symphony-board:hidden-repos', JSON.stringify([JSON.stringify(['github:github.com', 'sympoies/symphony-board'])]))`,
  });
  const graphProgramUnloadedOldServerRequestsBefore = graphNeighborhoodRequestUrls.length;
  await send("Page.reload");
  await waitHtml("document.querySelector('.graph-program-head') && document.querySelector('.graph-focus-load-fallback') && document.querySelectorAll('.react-flow__node [data-program-status]').length === 1");
  const graphProgramUnloadedOldServer = await readGraphProgram();
  graphProgramUnloadedOldServer.requests = graphNeighborhoodRequestUrls.slice(graphProgramUnloadedOldServerRequestsBefore);

  // The same tracker against a server that knows the scope: the neighbourhood,
  // then the program, which is what is held.
  await graphNeighborhoodControl();
  const graphProgramUnloadedRequestsBefore = graphNeighborhoodRequestUrls.length;
  await send("Page.reload");
  await waitHtml("document.querySelector('.graph-program-head') && document.querySelector('.graph-focus-load-ready') && document.querySelectorAll('.react-flow__node [data-program-status]').length === 1");
  const graphProgramUnloaded = await readGraphProgram();
  graphProgramUnloaded.requests = graphNeighborhoodRequestUrls.slice(graphProgramUnloadedRequestsBefore);

  // A tracker whose children are all hidden has no program for this viewer.
  // Without the untracked child (which nothing can hide) every child is in the
  // hidden repo: the neighbourhood answer shows no visible child, so no program
  // is requested and the focus opens as an ordinary neighbourhood whose depth
  // buttons work. (Nothing visible relates to it, so the canvas has no link to
  // draw; the side list holds the focused item.)
  await graphNeighborhoodControl("trackedOnly=1");
  const graphHiddenChildrenRequestsBefore = graphNeighborhoodRequestUrls.length;
  await send("Page.reload");
  await waitHtml("document.querySelector('.graph-list-card.active') && document.querySelector('.graph-focus-load-ready')?.textContent.includes('/1 hops')");
  const graphHiddenChildren = await readGraphProgram();
  graphHiddenChildren.requests = graphNeighborhoodRequestUrls.slice(graphHiddenChildrenRequestsBefore);
  graphHiddenChildren.focusedCard = (await send("Runtime.evaluate", { expression: "document.querySelector('.graph-list-card.active .card-title')?.textContent?.trim() || ''", returnByValue: true })).result.value || "";
  await clickGraphDepth(2);
  await waitHtml("document.querySelector('.graph-list-card.active') && document.querySelector('.graph-focus-load-ready')?.textContent.includes('/2 hops')");
  const graphHiddenChildrenDeeper = await readGraphProgram();
  graphHiddenChildrenDeeper.requests = graphNeighborhoodRequestUrls.slice(graphHiddenChildrenRequestsBefore + graphHiddenChildren.requests.length);
  await graphNeighborhoodControl();
  await send("Runtime.evaluate", { expression: "localStorage.removeItem('symphony-board:hidden-repos')" });

  // A focus link as it is usually shared: no range on the route. Its reload is
  // a cold start that seeds the range from the clock, then re-anchors it to the
  // contract's `generated_at` and loads again; the sample is months old, so the
  // two loads differ in which items have relations. Neither load is a change
  // the viewer made, so the focus survives both, and a tracker opens its
  // program. (A dropped focus goes when the second load lands, so the state is
  // read again after a pause.) Ranges are answered at the harness's startup
  // pace, so the lazily loaded Graph page mounts on the first load before the
  // second lands, which is the order a real network gives.
  const readRangelessFocus = async () => (await send("Runtime.evaluate", {
    expression: `(() => ({
      hash: decodeURIComponent(location.hash),
      activeCard: document.querySelector('.graph-list-card.active .card-title')?.textContent?.trim() || '',
      ready: !!document.querySelector('.graph-focus-load-ready'),
      programHead: !!document.querySelector('.graph-program-head'),
      programChildren: document.querySelectorAll('.react-flow__node [data-program-status]').length,
    }))()`,
    returnByValue: true,
  })).result.value || {};
  const reloadRangelessFocus = async (ref, readyExpr) => {
    await send("Runtime.evaluate", { expression: `location.hash = '#/graph?focus=${encodeURIComponent(ref)}'` });
    await send("Page.reload");
    await waitHtml(`(${readyExpr}) || !location.hash.includes('focus=')`);
    await sleep(750);
    return readRangelessFocus();
  };
  rangeResponseDelayMs = 500;
  const rangelessItemFocus = await reloadRangelessFocus(
    "github:github.com|ISSUE_a",
    "document.querySelector('.graph-list-card.active') && document.querySelector('.graph-focus-load-ready')",
  );
  const rangelessTrackerFocus = await reloadRangelessFocus(
    PROGRAM_TRACKER_REF,
    "document.querySelector('.graph-program-head') && document.querySelector('.graph-focus-load-ready') && document.querySelectorAll('.react-flow__node [data-program-status]').length === 3",
  );
  rangeResponseDelayMs = 0;
  // A facet the viewer picks that changes the listed items still drops the focus.
  await send("Runtime.evaluate", {
    expression: "Array.from(document.querySelectorAll('.controls .toggle-group')).find((g) => g.querySelector('.toggle-label')?.textContent === 'kind')?.querySelector('.toggle')?.click()",
  });
  await waitHtml("location.hash.includes('ikind=') && !location.hash.includes('focus=') && document.querySelector('.graph-list-kinds')");
  const rangelessFacetDrop = await readRangelessFocus();

  ws.close();

  // --- assertions ---
  // A tracker found through its neighbourhood: that request, then one for the
  // program, and nothing else.
  const twoStepProgramLoad = (requests = []) =>
    requests.length === 2 && /[?&]depth=1(&|$)/.test(requests[0]) && !/scope=/.test(requests[0]) && /[?&]scope=program(&|$)/.test(requests[1]);
  const graphTypeState = (step) => graphTypeToggleStates.find((state) => state.step === step) || {};
  const graphTypeMentionsOn = graphTypeState("mentions on");
  const graphTypeDefault = graphTypeState("default");
  const graphTypeParentOff = graphTypeState("parent off");
  const graphTypeBothOff = graphTypeState("parent and blocks off");
  const graphTypeRestored = graphTypeState("restored");
  const has = (h, s) => h.includes(s);
  const m = (h, re) => (h.match(re) || []).length;
  const classBlocks = (h, className) => [...h.matchAll(new RegExp(`class="${className}"[^>]*>([\\s\\S]*?)<\\/div>`, "g"))].map((x) => x[1] || "");
  const updatedBeforeCreated = (h, className) => {
    const blocks = classBlocks(h, className).filter((block) => block.includes("updated ") && block.includes("created "));
    return { count: blocks.length, ok: blocks.every((block) => block.indexOf("updated ") < block.indexOf("created ")) };
  };
  const boardCols = m(boardHtml, /class="col /g);
  // card root = `class="card"` OR `class="card …"` (e.g. the repo-highlight
  // `card card-accent`); match card followed by a space or the closing quote so
  // a modifier class doesn't drop the count. (Avoids matching card-head etc.)
  const boardCards = m(boardHtml, /class="card[ "]/g);
  const boardKindIcons = m(boardHtml, /icon-item-kind/g);
  const settingsRepos = m(settingsHtml, /class="settings-repo"/g);
  const settingIndex = (title) => (settingsDisplayModel.headings || []).indexOf(title);
  const expectedTabOrderBeforeMove = ["Live", "Commits", "Activity", "Metrics", "Board", "Graph", "Items", "Reviews", "Settings"];
  const expectedTabOrderAfterMove = ["Live", "Commits", "Activity", "Metrics", "Graph", "Board", "Items", "Reviews", "Settings"];
  const expectedContentRowsAfterMove = ["Commits", "Activity", "Metrics", "Graph", "Board", "Items", "Reviews"];
  const expectedStoredTabOrderAfterMove = JSON.stringify({ order: ["commits", "activity", "repo-analytics", "graph", "board", "items", "reviews"], version: 2 });
  const graphCards = m(graphListHtml, /class="graph-list-card/g);
  const graphListKindIcons = m(graphListHtml, /icon-item-kind/g);
  const activityRows = activityDomRows || m(activityHtml, /class="activity-row/g);
  const repoRows = m(repoHtml, /class="repo-name-main/g);
  const boardGraphLinks = m(board2Html, /class="card-graph"/g);
  const boardRelationCounts = m(board2Html, /class="[^"]*\bitem-metric-related\b[^"]*"/g);
  const graphListRelationCounts = m(graphListHtml, /class="[^"]*\bitem-metric-related\b[^"]*"/g);
  const graphListGraphLinks = m(graphListHtml, /class="card-graph"/g);
  const graphNodeRelationCounts = graphNodeMetricCounts.related || 0;
  const graphNodeThreadCounts = graphNodeMetricCounts.threads || 0;
  const boardTimeOrder = updatedBeforeCreated(boardHtml, "card-times muted");
  const graphNodeTimeOrder = updatedBeforeCreated(graphHtml, "rf-node-times muted");
  const graphListTimeOrder = updatedBeforeCreated(graphListHtml, "card-times muted");
  const normalizedStats = (text) => text.replace(/\s+/g, " ").trim();
  const hasStatText = (text, phrase) => normalizedStats(text).toLowerCase().includes(phrase);
  const statTotal = (text, label) => Number(new RegExp(`${label}\\s+total\\s+(\\d+)`, "i").exec(normalizedStats(text))?.[1] ?? Number.NaN);
  const boardInitialTotal = statTotal(boardInitialStats, "items");
  const boardNarrowTotal = statTotal(boardNarrowStats, "items");
  const graphInitialTotal = statTotal(graphInitialStats, "nodes");
  const graphNarrowTotal = statTotal(graphNarrowStats, "nodes");
  const expectedRangeButtons = ["today", "yesterday", "this week", "last week", "1w", "1mo", "3mo", "6mo", "1y"];
  const sameRangeButtons = (labels) => JSON.stringify(labels) === JSON.stringify(expectedRangeButtons);
  const portraitMissing = portraitResults.filter((r) => !r.ready);
  const portraitOverflow = portraitResults.filter((r) => r.overflow > 2);
  const phoneBoard = portraitResults.find((r) => r.preset === "phone-portrait" && r.page === "board") || {};
  const tabletBoard = portraitResults.find((r) => r.preset === "tablet-portrait" && r.page === "board") || {};
  const portraitRepos = portraitResults.filter((r) => r.page === "repo-analytics");
  const phoneFilterPages = portraitResults.filter((r) => r.preset === "phone-portrait" && !["commits", "settings", "debug"].includes(r.page));
  // Board + Graph carry the read-only StatsBar; on a phone it collapses by default.
  const phoneStatsPages = portraitResults.filter((r) => r.preset === "phone-portrait" && ["board", "graph"].includes(r.page));
  const phoneGraph = portraitResults.find((r) => r.preset === "phone-portrait" && r.page === "graph") || {};
  const tabletGraph = portraitResults.find((r) => r.preset === "tablet-portrait" && r.page === "graph") || {};
  const phoneHeaderPages = portraitResults.filter((r) => r.preset === "phone-portrait" && r.page !== "debug");
  const phoneContentPages = portraitResults.filter((r) => r.preset === "phone-portrait" && ["activity", "items", "commits", "reviews", "board", "graph", "repo-analytics"].includes(r.page));
  const phoneRangePages = portraitResults.filter((r) => r.preset === "phone-portrait" && r.page !== "settings");
  // Every content page (not Settings, not the chrome-less Debug page) renders the
  // shared date range, so every one of them collapses it behind a disclosure on a
  // phone — the first screen is content, not date pickers.
  const phoneRangeCollapsePages = portraitResults.filter((r) => r.preset === "phone-portrait" && !["settings", "debug"].includes(r.page));
  const liveSnapshotUrlsAfterPoll = Array.isArray(liveSnapshotAfterPoll.liveSnapshotUrls)
    ? liveSnapshotAfterPoll.liveSnapshotUrls
    : [];
  const hasLiveSnapshotUrl = (predicate) =>
    liveSnapshotUrlsAfterPoll.some((raw) => {
      try {
        return predicate(new URL(String(raw), "http://smoke.local"));
      } catch {
        return false;
      }
    });
  const phoneActivity = portraitResults.find((r) => r.preset === "phone-portrait" && r.page === "activity") || {};
  const portraitCommits = portraitResults.filter((r) => r.page === "commits");
  const phoneCommits = portraitCommits.filter((r) => r.preset === "phone-portrait");
  // Each fill case/tab must: render the page + scroller, keep the document from
  // scrolling (the panel absorbs the overflow), scroll the panel internally, and
  // reach near the viewport bottom (the gap is just the page margin + .app-wide
  // padding + any bottom inset, so allow up to ~90px for the inset case).
  const debugFillChecks = debugFillResults.flatMap((r) => {
    const where = `debug fill ${r.case}/${r.tab}`;
    return [
      [r.found, `${where}: page + scroller rendered`],
      [r.found && r.docOverflowY <= 2, `${where}: document does not scroll (overflow ${r.docOverflowY ?? "?"}px)`],
      [r.found && r.scrollerScrolls, `${where}: scroller scrolls internally`],
      [r.found && ["auto", "scroll"].includes(r.scrollerOverflowY), `${where}: scroller overflowY=${r.scrollerOverflowY}`],
      [r.found && r.pageBottomGap >= 0 && r.pageBottomGap <= 90, `${where}: fills near viewport bottom (gap ${r.pageBottomGap}px)`],
    ];
  });
  const debugSync = debugFillResults.find((r) => r.tab === "sync" && r.found);
  const debugStickyCheck = [!!debugSync && debugSync.stickyHeader === "sticky", `debug fill: Sync runs header sticky (${debugSync ? debugSync.stickyHeader : "n/a"})`];
  const debugSyncGqlCheck = [
    !!debugSync && debugSync.syncGqlCostHeader === true && debugSync.syncGqlCostNumeric === true && debugSync.syncGqlCostNullPlaceholder === true &&
      debugSync.syncGqlReqHeader === true && debugSync.syncGqlReqNumeric === true &&
      debugSync.syncGqlNoCostHeader === true && debugSync.syncGqlNoCostNumeric === true,
    `debug fill: Sync runs renders gql telemetry columns (${JSON.stringify(debugSync)})`,
  ];
  const badTitleLinkHitTargets = titleLinkHitTargets.filter((target) => !target.ok);
  const threeColumnAuthorName = commitsAuthorNameWidths.find((row) => row.width === 1280) || {};
  const laptopAuthorName = commitsAuthorNameWidths.find((row) => row.width === 1512) || {};
  const narrowAuthorName = commitsAuthorNameWidths.find((row) => row.width === 933) || {};

  const checks = [
    [slimCommitsUrls.length >= 1 && slimCommitsUrls.every((url) => url.includes("view=commits")), `range view: a cold start on Commits requests the slim commits view (${JSON.stringify(slimCommitsUrls)})`],
    [slimThenItemsUrls.length === 1 && !slimThenItemsUrls[0].includes("view=") && slimItemsRows > 0, `range view: opening Items replaces the slim env with one complete request (${JSON.stringify(slimThenItemsUrls)}, ${slimItemsRows} rows)`],
    [itemsLoadingTabs.tabs > 1 && itemsLoadingTabs.active === "Items", `range view: the tabs stay while the complete env loads (${JSON.stringify(itemsLoadingTabs)})`],
    [commitsWhileLoading.hash === "#/commits" && commitsWhileLoading.rows > 0 && commitsWhileLoading.loadingView === false, `range view: Commits shows its loaded rows while the complete env loads (${JSON.stringify(commitsWhileLoading)})`],
    [backToCommitsUrls.length === 0, `range view: returning to Commits keeps the complete env without a new request (${JSON.stringify(backToCommitsUrls)})`],
    [Object.values(failedCompletePages).every((view) => view.retry === "Retry now" && view.tabs > 1 && view.page === false && view.counts === false && !view.headline.includes("cached data")), `range view: a failed complete request shows the error and Retry instead of slim counts (${JSON.stringify(failedCompletePages)})`],
    [JSON.stringify(viewsForCommits) === '["commits"]', `range view: from a cold start on Live, Commits waits for one slim request only (${JSON.stringify(viewsForCommits)})`],
    [JSON.stringify(viewsForItems) === '["commits","complete"]', `range view: Items asks for the complete range once (${JSON.stringify(viewsForItems)})`],
    [["commits", "items"].every((page) => pageOpenRows.some((row) => row.startsWith(page) && /waiting .+receiving .+parsing .+drawing \d/.test(row))), `debug: Diagnostics shows the opening and drawing time of Commits and Items (${JSON.stringify(pageOpenRows)})`],
    [reconnectRequests === 1, `settings: Connect to the same server loads the data again (${reconnectRequests} requests)`],
[stoppedOldRange, `range view: choosing another range ends the request for the old one, and none for the new one (${JSON.stringify(stoppedUrls)})`],
    [stoppedOldComplete, `range view: on Items, choosing another range ends the old complete request, and not the new one (${JSON.stringify({ completeUrls, completeStopped })})`],
    [JSON.stringify(lateSlim.views) === '["commits","complete"]' && lateSlim.refreshRunning && lateSlim.rowsBefore > 0 && lateSlim.rowsAfter === lateSlim.rowsBefore && !lateSlim.loadingView, `range view: a late slim refresh from Live does not replace the complete range on Items (${JSON.stringify(lateSlim)})`],
    [commitsAfterFailure > 0, `range view: Commits keeps its rows after a failed complete request (${commitsAfterFailure})`],
    [retriedItems === slimItemsRows, `range view: Retry loads the complete range and opens Items (${retriedItems} of ${slimItemsRows} rows)`],
    ...commitsLinkDecoration.map((result, index) => {
      const width = [412, 1280][index];
      const covered = ["title", "repo", "author", "pullRequest", "branch", "sha"];
      const pass = covered.every((name) => result[name]?.count > 0 && result[name].lines.every((line) => line === "none"));
      return [pass, `commits: links have no text underline at ${width}x900 (${JSON.stringify(result)})`];
    }),
    ...destinationMenuChecks,
    ...outboundChecks,
    ...debugFillChecks,
    debugStickyCheck,
    debugSyncGqlCheck,
    [wideFillShort.length === 0 && wideFillCovered === wideFillExpected, `app: primary pages fill the full-bleed shell on wide viewports (covered ${wideFillCovered}/${wideFillExpected}, short ${JSON.stringify(wideFillShort)})`],
    // Commits: three columns sharing the width by ratio, 40/30/30. The list
    // LEADS — it carries the long strings, and an even split ellipsized all of
    // them — while the two supporting columns are equal to each other. The
    // range's SHAPE over time lives in the overview; the rail keeps the ranked
    // facets that are also navigation.
    // The fill is bounded to the tier it was designed for. Outside it the columns
    // keep their natural size: below, they share one column and a pane height each
    // would make the page two screens tall; above, the charts relayout to fixed
    // rows a grown box cannot fill.
    [
      commitsFillTiers.length === 6 &&
        commitsFillTiers.every((t) =>
          t.tier === "three-column"
            ? t.minHeightPx > 0 &&
              t.overviewDisplay === "flex" &&
              t.dayBlockGrow > 0 &&
              t.dayStripGrow > 0 &&
              Math.abs(t.overviewShort) <= 2 &&
              Math.abs(t.railShort) <= 2 &&
              t.overviewTail <= 8 &&
              t.railTail <= 8 &&
              t.chartTail <= 12
            : t.tier === "panes"
              ? // The same invariant -- both columns end with the list -- reached
                // another way: a grid whose last row takes the spare height, and
                // no strip left to grow. The tails are not asserted here. Panes
                // sit side by side in this tier, and the shorter of a pair is
                // allowed to end above its neighbour.
                t.overviewDisplay === "grid" &&
                t.dayBlockGrow === null &&
                t.dayStripGrow === null &&
                Math.abs(t.overviewShort) <= 2 &&
                Math.abs(t.railShort) <= 2
              : t.tier === "stack"
                ? // The laptop tier reaches it a third way: each column is one
                  // stack at its designed heights that scrolls inside a column
                  // exactly as tall as the list. Nothing grows.
                  t.overviewDisplay === "flex" &&
                  t.dayBlockGrow === null &&
                  t.dayStripGrow === null &&
                  Math.abs(t.overviewShort) <= 2 &&
                  Math.abs(t.railShort) <= 2
              : t.minHeightPx <= 0 &&
                t.overviewDisplay === "grid" &&
                t.dayBlockGrow === 0 &&
                t.dayStripGrow === 0,
        ),
      `commits: the supporting columns fill at every three-column width (${JSON.stringify(commitsFillTiers)})`,
    ],
    [
      JSON.stringify(commitsStack.panes) === JSON.stringify(["stack", "stack"]) &&
        JSON.stringify(commitsStack.overviewBlocks) ===
          JSON.stringify(["Commit overview", "Commit rhythm", "Commits per day", "Lines changed per day", "When", "Largest commits", "Change requests"]) &&
        ["Top authors", "Top repos", "Top branches", "Commit types", "Hot files"].every((t) => (commitsStack.railBlocks || []).includes(t)) &&
        commitsStack.tiles >= 11 &&
        commitsStack.overviewScrolls === true &&
        commitsStack.railScrolls === true &&
        Math.abs(commitsStack.overviewShort) <= 2 &&
        Math.abs(commitsStack.railShort) <= 2 &&
        commitsStack.rankFlow === "row" &&
        // The authors keep the facts a 430px column has room for.
        JSON.stringify(commitsStack.authorHead) === JSON.stringify(["author", "", "commits", "share", "days", "per day"]) &&
        commitsStack.authorRowFacts === 3 &&
        // Eight rows in this tier, where the plain digest draws six.
        commitsStack.typeRows > 6 &&
        commitsStack.overviewScrollX <= 1 &&
        commitsStack.railScrollX <= 1 &&
        // The card's facts use its whole width, not the column left of the sha.
        commitsStack.rowLayout === "stacked" &&
        commitsStack.metaSpan != null && Math.abs(commitsStack.metaSpan) <= 2 &&
        commitsStack.cardHeight <= 124 &&
        (commitsStack.spill || []).length === 0 &&
        commitsStack.pageOverflowX <= 0,
      `commits: on a 14" laptop the supporting columns stack the wide tier's panes and scroll inside themselves (${JSON.stringify(commitsStack)})`,
    ],
    [
      commitsAuthorNameWidths.length === 3 &&
        commitsAuthorNameWidths.every((row) => row.found && row.accessibleName.includes(row.label) && row.tipText.includes(row.label) && !row.overlap && !row.railOverflowX) &&
        laptopAuthorName.visible && laptopAuthorName.ellipsis &&
        laptopAuthorName.nameWidth <= 90 && laptopAuthorName.nameScrollWidth > laptopAuthorName.nameWidth &&
        !threeColumnAuthorName.visible && !narrowAuthorName.visible,
      `commits: long Top authors names clip in the visible laptop tier and stay accessible without overflow at 1280px and narrow width (${JSON.stringify(commitsAuthorNameWidths)})`,
    ],
    [
      commitsDetailFill.found === true && commitsDetailFill.tail <= 24,
      `commits: selecting a commit does not stretch the detail card (${JSON.stringify(commitsDetailFill)})`,
    ],
    [
      commitsRailWide.found === true &&
        commitsRailWide.sideBySide === true &&
        commitsRailWide.listWidth > commitsRailWide.overviewWidth &&
        commitsRailWide.listWidth > commitsRailWide.railWidth &&
        Math.abs(commitsRailWide.overviewWidth - commitsRailWide.railWidth) <= 2 &&
        commitsRailWide.dayBars > 0 &&
        commitsRailWide.hourBars === 24 &&
        commitsRailWide.summaryTiles >= 4 &&
        commitsRailWide.rhythmCells > 300 &&
        commitsRailWide.rhythmCellPx?.w >= 6 &&
        commitsRailWide.rhythmCellPx?.h >= 6 &&
        commitsRailWide.rhythmMonthSpread > 100 &&
        commitsRailWide.rhythmScrollChrome?.vertical === 0 &&
        commitsRailWide.rhythmScrollChrome?.horizontal === 0 &&
        commitsRailWide.rhythmScrollChrome?.scrollable === true &&
        commitsRailWide.rhythmLatestVisible === true &&
        commitsRailWide.overviewBlocks > 0 &&
        commitsRailWide.overviewCards === commitsRailWide.overviewBlocks &&
        commitsRailWide.repoRows > 0 &&
        // Every figure still DRAWS. The bars size themselves with a percentage,
        // so a container that grows without a definite height collapses them to
        // nothing while the card around it still looks filled -- the container
        // assertions below cannot see that, and did not.
        commitsRailWide.drawnBars?.dayBar > 0 &&
        commitsRailWide.drawnBars?.hourBar > 0 &&
        commitsRailWide.drawnBars?.rankBar > 0 &&
        // Both supporting columns end level with the list, and the height they
        // gained went into the charts rather than into blank card.
        Math.abs(commitsRailWide.columnFill?.overviewShort) <= 2 &&
        Math.abs(commitsRailWide.columnFill?.railShort) <= 2 &&
        commitsRailWide.columnFill?.chartPx >= 76 &&
        commitsRailWide.columnFill?.stripPx >= 56 &&
        commitsRailWide.columnFill?.blockSlack <= 8 &&
        // Nothing ellipsized anywhere in the list; the meta over more than one
        // line (one line is ~20px, so 40 is the two-line floor); and the WORST
        // row leaving almost nothing reserved-but-undrawn.
        commitsRailWide.commitCard?.clipped.length === 0 &&
        commitsRailWide.commitCard?.metaHeight >= 40 &&
        commitsRailWide.commitCard?.slack <= 24 &&
        commitsRailWide.commitCard?.metaSpan != null &&
        Math.abs(commitsRailWide.commitCard.metaSpan) <= 2 &&
        ["Commits per day", "When", "Commit rhythm", "Top repos", "Top branches", "Commit types", "Top authors"].every((t) => (commitsRailWide.blocks || []).includes(t)),
      `commits: the list leads three ratio columns carrying list, overview and digest rail (${JSON.stringify(commitsRailWide)})`,
    ],
    // The rhythm sits second, directly under the range summary: it is what gives
    // the summary's numbers a scale ("1,810 commits" against a year of them),
    // so it reads with the tiles rather than after the two strips.
    [
      JSON.stringify(commitsRailWide.overviewOrder) ===
        JSON.stringify(["Commit overview", "Commit rhythm", "Commits per day", "When"]),
      `commits: the overview column reads summary -> rhythm -> per-day -> hour (${JSON.stringify(commitsRailWide.overviewOrder)})`,
    ],
    // One gap between panes, the same --pane-gap the two-column pages use. The
    // list's scrollbar gutter lives inside its own track, so uncompensated the
    // left gap reads half again as wide as the right one on the same row.
    [
      commitsRailWide.paneGaps != null &&
        // The load-bearing term: only this one can see the compensation
        // regress. `right` is measured between two marginless grid items, so it
        // is the declared gap by construction -- which is why the second term
        // compares it to the TOKEN (catching a gap that drifts away from the
        // rest of the app) rather than to a literal it can never fail.
        Math.abs(commitsRailWide.paneGaps.left - commitsRailWide.paneGaps.right) <= 1 &&
        commitsRailWide.paneGaps.token > 0 &&
        Math.abs(commitsRailWide.paneGaps.right - commitsRailWide.paneGaps.token) <= 1,
      `commits: both gaps between the three panes are the same width (${JSON.stringify(commitsRailWide.paneGaps)})`,
    ],
    [
      commitsRailWide.found === true &&
        commitsRailWide.gutterLeft <= 2 &&
        commitsRailWide.gutterRight <= 2,
      `commits: the three columns span their container, so the split lines up with the full-bleed chrome above it (gutters left=${commitsRailWide.gutterLeft} right=${commitsRailWide.gutterRight})`,
    ],
    [
      commitsAuthorMerge.found === true &&
        commitsAuthorMerge.avatarSrc === SMOKE_AUTHOR_AVATAR &&
        commitsAuthorMerge.hasMerged === true &&
        commitsAuthorMerge.hasFacet === false,
      `commits: the directory collapses a person's logins into one Top authors row (${JSON.stringify(commitsAuthorMerge)})`,
    ],
    [
      commitsSourceChip.found === true &&
        commitsSourceChip.clicked === true &&
        commitsSourceChip.chips >= 2 &&
        commitsSourceChip.repoBefore != null &&
        commitsSourceChip.branchBefore != null &&
        commitsSourceChipApplied.hasSource === true &&
        commitsSourceChipApplied.hasRepo === false &&
        commitsSourceChipApplied.hasBranch === false &&
        commitsSourceChipApplied.pressed === 1 &&
        commitsSourceChipApplied.rows > 0,
      `commits: a source chip applies the source and drops the repo and branch pins it cannot satisfy (${JSON.stringify(commitsBranchPin)} ${JSON.stringify(commitsSourceChip)} -> ${JSON.stringify(commitsSourceChipApplied)})`,
    ],
    // The rail is navigation: a Top repos click writes the same route filter the
    // dropdown writes, and the clicked row shows as pressed.
    [
      commitsRailFilter.clicked === true &&
        commitsRailFilterApplied.hasRepoParam === true &&
        commitsRailFilterApplied.pressed === true,
      `commits: a rail repo row applies the route repo filter (${JSON.stringify(commitsRailFilter)} -> ${JSON.stringify(commitsRailFilterApplied)})`,
    ],
    // Facet rule: with one repo selected the LIST narrows, but Top repos must
    // still offer the others. Counting the rail off the visible rows instead
    // would leave exactly one row here.
    [
      commitsRailFacet.repoRows > 1 &&
        commitsRailFacet.pressedRows === 1 &&
        commitsRailFacet.rowsInList > 0 &&
        commitsRailWide.repoRows > 0 &&
        commitsRailFacet.repoRows >= commitsRailWide.repoRows,
      `commits: the rail keeps offering other repos after one is selected — the facet rule (before ${commitsRailWide.repoRows} rows, after ${JSON.stringify(commitsRailFacet)})`,
    ],
    // Master-detail: selecting a row inserts detail before the digest, moving
    // the original range context down intact; selecting it again removes only
    // the detail.
    [
      commitDetailSelect.clicked === true &&
        commitDetailShown.hasDetail === true &&
        commitDetailShown.hasTitle === true &&
        commitDetailShown.hasDigest === true &&
        commitDetailShown.sharesContext === true &&
        commitDetailShown.overviewStartsAfterDetail === true &&
        commitDetailShown.navigationHidden === true &&
        commitDetailShown.flowGap === commitDetailShown.contextGap &&
        commitDetailShown.railStillThere === true &&
        commitDetailShown.selectedRows === 1 &&
        commitDetailVisibilityByViewport.length === 4 &&
        commitDetailVisibilityByViewport.every((r) =>
          r.found === true &&
          r.hasDigest === true &&
          r.sharesContext === true &&
          (r.tier === "compact-split" ? r.overviewHidden === true : (
            r.overviewStartsAfterDetail === true &&
            r.navigationHidden === true &&
            r.flowGap === r.contextGap &&
            r.sameWidth === true &&
            Math.abs(r.overviewShort) <= 2 &&
            r.firstBlockVisiblePx > 0
          ))
        ) &&
        commitDetailToggledOff.hasDetail === false &&
        commitDetailToggledOff.hasDigest === true &&
        commitDetailToggledOff.railStillThere === true,
      `commits: selection preserves desktop overview and prioritizes compact detail (${JSON.stringify(commitDetailShown)}, tiers=${JSON.stringify(commitDetailVisibilityByViewport)} -> ${JSON.stringify(commitDetailToggledOff)})`,
    ],
    [
      commitDetailShown.shaIsHex === true && commitDetailShown.shaLength === 40,
      `commits: the detail shows the FULL commit sha, not the abbreviation (length=${commitDetailShown.shaLength}, hex40=${commitDetailShown.shaIsHex})`,
    ],
    [
      commitRowKeyboard.found === true &&
        commitRowKeyboard.focusable === true &&
        commitRowKeyboard.focused === true &&
        commitRowKeyboardOpened === true,
      `commits: a commit row is focusable and Enter opens its detail (${JSON.stringify(commitRowKeyboard)}, opened=${commitRowKeyboardOpened})`,
    ],
    [
      railRowSemantics.found === true &&
        railRowSemantics.tag === "BUTTON" &&
        railRowSemantics.explicitRole === null &&
        railRowSemantics.inListitem === true &&
        railRowSemantics.pressedBefore === "false" &&
        railRowPressedAfter === "true",
      `commits: a rail row is a button inside a listitem and exposes aria-pressed (${JSON.stringify(railRowSemantics)}, after=${railRowPressedAfter})`,
    ],
    [
      commitsRailNarrow.found === true && commitsRailNarrow.sideBySide === true,
      `commits: the compact rail stays beside the list below the analytics split floor (${JSON.stringify(commitsRailNarrow)})`,
    ],
    [
      commitsRailForcedWide.found === true &&
        commitsRailForcedWide.sideBySide === true &&
        commitsRailForcedWide.deadRight >= 0 &&
        commitsRailForcedWide.deadRight <= 1 &&
        commitsRailForcedWide.paneGap != null &&
        commitsRailForcedWide.paneGap.token > 0 &&
        Math.abs(commitsRailForcedWide.paneGap.left - commitsRailForcedWide.paneGap.token) <= 1,
      `commits: the forced wide viewport puts the rail beside the list with no stranded width (${JSON.stringify(commitsRailForcedWide)})`,
    ],
    // Activity's third column appears at the breakpoint and not below it.
    [
      (() => {
        const at = (name) => activityRailByViewport.find((r) => r.viewport === name) || {};
        const wide = at("wide");
        const edge = at("at-breakpoint");
        const below = at("below");
        const hasAll = (r) => ["Who", "Where", "Branches", "What", "How"].every((t) => (r.titles || []).includes(t));
        return (
          wide.hasRail === true && wide.columns === 3 && hasAll(wide) &&
          edge.hasRail === true && edge.columns === 3 &&
          // Below the pane tiers the page keeps its two columns, feed and
          // overview, and draws no rail at all.
          below.hasRail === false && below.columns === 2
        );
      })(),
      `activity: the who/where/what rail is the third column from the pane tiers only (${JSON.stringify(activityRailByViewport)})`,
    ],
    [
      activityRailByViewport.find((r) => r.viewport === "wide")?.maintainerAvatarSrc === SMOKE_AUTHOR_AVATAR,
      `activity: Who renders the canonical maintainer's provider photo (${activityRailByViewport.find((r) => r.viewport === "wide")?.maintainerAvatarSrc || "none"})`,
    ],
    // The same reader-facing gap the Commits split is held to, on the page that
    // had it wrong for the same reason: the feed's scrollbar is reserved inside
    // its own track, so the overview beside it sat 22px away while every other
    // pane on the page sat 12.
    [
      activityRailByViewport.every((r) => r.paneGaps && r.paneGaps.token > 0 && Math.abs(r.paneGaps.left - r.paneGaps.token) <= 1),
      `activity: the feed leaves one pane gap beside it, bar or no bar (${JSON.stringify(activityRailByViewport.map((r) => ({ width: r.width, ...r.paneGaps })))})`,
    ],
    [
      // Activity keeps its two-up tier: its rail track is wide at this size.
      // Commits deliberately does NOT -- its rail is a 700px sidebar there, and
      // two-up would give ~344px panes, narrower than the six-bar charts read
      // at. Neither may overflow its card whichever shape it takes.
      railTwoUp.length === 2 &&
        railTwoUp.every((r) => r.found === true && r.overflowing.length === 0 && r.overflowingCounts.length === 0 && r.fullBarCountOverflow != null && r.fullBarCountOverflow <= 2) &&
        railTwoUp.find((r) => r.page === "activity")?.columns === 2 &&
        railTwoUp.find((r) => r.page === "activity")?.actorRows > 1 &&
        railTwoUp.find((r) => r.page === "activity")?.visibleActorNames ===
          railTwoUp.find((r) => r.page === "activity")?.actorRows &&
        railTwoUp.find((r) => r.page === "commits")?.columns === 2,
      `rails: both rails flow two-up at 2560px, Activity with visible actor accounts, neither overflowing (${JSON.stringify(railTwoUp)})`,
    ],
    [
      railTwoUp.length === 2 &&
        railTwoUp.every((r) =>
          // Repos plus at least two label charts per rail (types and branches on
          // Commits; kinds and actions on Activity).
          (r.labelCharts || []).length >= 3 &&
          r.labelCharts.every(({ bars }) => {
            const counts = new Set(bars.map((b) => b.count));
            return (
              bars.length > 0 &&
              bars.every((b) => b.offCentre != null && b.offCentre <= 3) &&
              // Ranked, so widths never increase down the list...
              bars.every((b, i) => i === 0 || b.barPx <= bars[i - 1].barPx) &&
              // ...and different counts must not all draw the same bar.
              (counts.size < 2 || new Set(bars.map((b) => b.barPx)).size > 1)
            );
          }),
        ),
      `rails: every text-label chart draws its rows in proportion to their counts, level with their names (${JSON.stringify(railTwoUp.map((r) => ({ page: r.page, labelCharts: r.labelCharts })))})`,
    ],
    [
      railTwoUp.length === 2 && railTwoUp.every((r) => r.countFontPx >= 11 && r.nameFontPx >= 12),
      `rails: row labels and counts are legible at the rows tier (${JSON.stringify(railTwoUp.map((r) => ({ page: r.page, count: r.countFontPx, name: r.nameFontPx })))})`,
    ],
    [
      // Under one pixel per column: the cells grow a whole pixel at a time so
      // the 53 columns stay even at any device pixel ratio, which leaves at most
      // 52px unclaimed. It was 107px and 227px at a fixed 9px cell.
      railTwoUp.length === 2 && railTwoUp.every((r) => r.calendarSlack != null && r.calendarSlack >= 0 && r.calendarSlack < 53),
      `rhythm: the year calendar fills a card wider than its minimum (${JSON.stringify(railTwoUp.map((r) => ({ page: r.page, slack: r.calendarSlack })))})`,
    ],
    [
      (railTwoUp.find((r) => r.page === "commits")?.chipWidePx ?? 0) > 150,
      `commits: a long branch name uses the row's spare width instead of stopping at 150px (${railTwoUp.find((r) => r.page === "commits")?.chipWidePx}px)`,
    ],
    [
      commitsWidePanes.found === true &&
        commitsWidePanes.rowLayout === "inline" &&
        commitsWidePanes.tracks[0] > 760 &&
        Math.abs(commitsWidePanes.tracks[1] - commitsWidePanes.tracks[2]) <= 2 &&
        commitsWidePanes.tracks[1] >= 800 &&
        commitsWidePanes.overviewColumns === 2 &&
        commitsWidePanes.railColumns === 2 &&
        JSON.stringify(commitsWidePanes.overviewTitles) ===
          JSON.stringify(["Commit overview", "Commit rhythm", "Commits per day", "Lines changed per day", "When", "Largest commits", "Change requests"]) &&
        JSON.stringify(commitsWidePanes.railTitles) ===
          JSON.stringify(["Top authors", "Top repos", "Top branches", "Commit types", "Hot files"]) &&
        commitsWidePanes.spilling.length === 0 &&
        commitsWidePanes.pageOverflowX <= 0,
      `commits: from the wide-panes tier the list keeps its inline rows beside two supporting columns of two modules each (${JSON.stringify({ tracks: commitsWidePanes.tracks, rowLayout: commitsWidePanes.rowLayout, overview: commitsWidePanes.overviewTitles, rail: commitsWidePanes.railTitles, cols: [commitsWidePanes.overviewColumns, commitsWidePanes.railColumns], spilling: commitsWidePanes.spilling })})`,
    ],
    [
      commitsWidePanes.legacyStrips === 0 &&
        commitsWidePanes.dayColumns > 0 &&
        commitsWidePanes.daySeries.length >= 2 &&
        commitsWidePanes.dayPlotPx > 0 &&
        commitsWidePanes.dayPlotPx <= 200 &&
        commitsWidePanes.dayBarWidthPx > 0 &&
        commitsWidePanes.dayBarWidthPx <= 28 &&
        commitsWidePanes.dayAxis.length >= 1 &&
        commitsWidePanes.dayScale.length === 3 &&
        commitsWidePanes.churnBars > 0 &&
        commitsWidePanes.churnPlotPx <= 200 &&
        commitsWidePanes.punchRows > 0 &&
        commitsWidePanes.punchCells === commitsWidePanes.punchRows * 24,
      `commits: wide-tier charts keep a designed height and thin marks instead of growing with the pane (${JSON.stringify({ legacy: commitsWidePanes.legacyStrips, plot: commitsWidePanes.dayPlotPx, bar: commitsWidePanes.dayBarWidthPx, series: commitsWidePanes.daySeries, axis: commitsWidePanes.dayAxis, scale: commitsWidePanes.dayScale, churn: [commitsWidePanes.churnBars, commitsWidePanes.churnPlotPx], punch: [commitsWidePanes.punchRows, commitsWidePanes.punchCells] })})`,
    ],
    [
      Math.abs(commitsWidePanes.overviewShort) <= 2 &&
        Math.abs(commitsWidePanes.railShort) <= 2 &&
        // No taller than the page already is at the tier below: the columns are
        // scrollers now, and a scroller that grew with its content instead
        // would push the document.
        commitsWidePanes.pageOverflow <= commitsPageOverflowBaseline &&
        commitsWidePanes.overviewSelfScroll <= 1 &&
        commitsWidePanes.railSelfScroll <= 1 &&
        Math.abs(commitsWidePanes.overviewPaneShort) <= 2 &&
        Math.abs(commitsWidePanes.railPaneShort) <= 2 &&
        commitsWidePanes.largestScrollsInside === true &&
        commitsWidePanes.largestRows > 0 &&
        commitsWidePanes.repoRows > 0 &&
        commitsWidePanes.branchRows > 0,
      `commits: the spare height goes to lists, and both columns still end with the list beside them (${JSON.stringify({ overviewShort: commitsWidePanes.overviewShort, railShort: commitsWidePanes.railShort, selfScroll: [commitsWidePanes.overviewSelfScroll, commitsWidePanes.railSelfScroll], paneShort: [commitsWidePanes.overviewPaneShort, commitsWidePanes.railPaneShort], largestScrollsInside: commitsWidePanes.largestScrollsInside, pageOverflow: commitsWidePanes.pageOverflow, largest: commitsWidePanes.largestRows, repos: commitsWidePanes.repoRows, branches: commitsWidePanes.branchRows })})`,
    ],
    [
      commitsWidePanes.tiles === 11 &&
        commitsWidePanes.rhythmFacts >= 4 &&
        commitsWidePanes.authorExtras === 5 &&
        commitsWidePanes.authorHeadDrift != null &&
        commitsWidePanes.authorHeadDrift <= 2 &&
        commitsWidePanes.repoHeadDrift != null &&
        commitsWidePanes.repoHeadDrift <= 2 &&
        commitsWidePanes.typeRows > 1 &&
        commitsWidePanes.hotRows > 1,
      `commits: the wide tier adds facts the narrow one has no room for (${JSON.stringify({ tiles: commitsWidePanes.tiles, facts: commitsWidePanes.rhythmFacts, authorExtras: commitsWidePanes.authorExtras, headDrift: [commitsWidePanes.authorHeadDrift, commitsWidePanes.repoHeadDrift], types: commitsWidePanes.typeRows, hot: commitsWidePanes.hotRows })})`,
    ],
    [
      JSON.stringify(commitsWideSplitByRepo.pressed) === JSON.stringify(["repo"]) &&
        (commitsWideSplitByRepo.series || []).length >= 2 &&
        JSON.stringify(commitsWideSplitByRepo.series) !== JSON.stringify(commitsWidePanes.daySeries),
      `commits: the per-day chart re-cuts by repo on request (${JSON.stringify(commitsWideSplitByRepo)} from ${JSON.stringify(commitsWidePanes.daySeries)})`,
    ],
    [
      hotFiles.title === "Hot files" &&
        JSON.stringify(hotFiles.options) === JSON.stringify(["files", "dirs", "scopes"]) &&
        JSON.stringify(hotFiles.pressed) === JSON.stringify(["files"]) &&
        /^\d[\d,]* of \d[\d,]* scanned$/.test(hotFiles.meta || "") &&
        hotFiles.rows > 1 &&
        hotFiles.selectable === hotFiles.rows &&
        /SmokeFile\d\.tsx/.test(hotFiles.firstName || "") &&
        hotFiles.firstBarPx >= 24 &&
        hotFiles.headDrift != null &&
        hotFiles.headDrift <= 2 &&
        hotFiles.headLines <= 26 &&
        hotFiles.spill === 0 &&
        (hotFiles.tiles || []).includes("files changed"),
      `commits: the producer's file aggregate is a ranked pane with its coverage, and a tile (${JSON.stringify(hotFiles)})`,
    ],
    [
      hotFilesNarrowed.on === 1 &&
        / of /.test(hotFilesNarrowed.count || "") &&
        hotFilesNarrowed.count !== hotFiles.count &&
        /^path: .*SmokeFile\d\.tsx ×$/.test(hotFilesNarrowed.chip || "") &&
        (hotFilesNarrowed.listRepos || []).length === 1 &&
        hotFiles.repoRows > 1 &&
        hotFilesNarrowed.repoRows === 1 &&
        !!hotFilesNarrowed.authorTop &&
        hotFilesNarrowed.authorTop !== hotFiles.authorTop &&
        !!hotFilesNarrowed.branchTop &&
        hotFilesNarrowed.branchTop !== hotFiles.branchTop &&
        hotFilesCleared.authorTop === hotFiles.authorTop &&
        hotFilesNarrowed.rows === hotFiles.rows &&
        hotFilesCleared.count === hotFiles.count &&
        hotFilesCleared.chip === "" &&
        hotFilesCleared.on === 0,
      `commits: a hot file row narrows the list and every pane to the commits that touched it, and the toolbar chip clears it (${JSON.stringify({ before: hotFiles.count, narrowed: { count: hotFilesNarrowed.count, chip: hotFilesNarrowed.chip, listRepos: hotFilesNarrowed.listRepos, repoRows: [hotFiles.repoRows, hotFilesNarrowed.repoRows], authorTop: [hotFiles.authorTop, hotFilesNarrowed.authorTop], branchTop: [hotFiles.branchTop, hotFilesNarrowed.branchTop], on: hotFilesNarrowed.on }, cleared: { count: hotFilesCleared.count, chip: hotFilesCleared.chip } })})`,
    ],
    [
      hotDirs.title === "Hot directories" &&
        hotDirs.rows > 0 &&
        /^(\(root\)|\S*\/)( · |$)/.test(hotDirs.firstName || "") &&
        hotScopes.title === "Commit scopes" &&
        hotScopes.rows > 1 &&
        hotScopes.selectable === 0 &&
        hotUnderAuthor.title === "Commit scopes" &&
        (hotUnderAuthor.options || []).length === 0 &&
        !(hotUnderAuthor.tiles || []).includes("files changed"),
      `commits: the pane also shows directories and scopes, and falls back to scopes under a filter the aggregate cannot describe (${JSON.stringify({ dirs: [hotDirs.title, hotDirs.rows, hotDirs.firstName], scopes: [hotScopes.title, hotScopes.rows], underAuthor: [hotUnderAuthor.title, hotUnderAuthor.options] })})`,
    ],
    [
      commitsChangeRequests.rows > 0 &&
        commitsChangeRequests.linkedWithoutChip === 0 &&
        commitsChangeRequests.unlinkedWithChip === 0 &&
        (commitsChangeRequests.chips || []).length > 0 &&
        (commitsChangeRequests.chips || []).every((chip) => /^[#!]\d+$/.test(chip)) &&
        (commitsChangeRequests.chipHrefs || []).length > 0 &&
        (commitsChangeRequests.chipHrefs || []).every((href) => href.startsWith("#/items?") && href.includes("ikind=change_request")) &&
        (commitsChangeRequests.tiles || []).includes("no change request") &&
        commitsChangeRequests.paneRows > 0 &&
        /^[#!]\d+ \S/.test(commitsChangeRequests.paneFirst || "") &&
        /with commits in range/.test(commitsChangeRequests.paneMeta || "") &&
        commitsChangeRequests.sameRow === true &&
        commitsChangeRequests.sideBySide === true &&
        commitsChangeRequests.paneSpill === 0,
      `commits: a commit's change request is a chip on its row and the range regroups by change request beside Largest commits (${JSON.stringify(commitsChangeRequests)})`,
    ],
    [
      commitDetailLinked.row === true &&
        /^[#!]\d+$/.test(commitDetailLinked.chip || "") &&
        ["merged", "open", "closed", "draft"].includes(commitDetailLinked.badge) &&
        commitDetailNone.row === true &&
        commitDetailNone.chip === "" &&
        /^none/.test(commitDetailNone.text || "") &&
        commitDetailUnknown.hasDetail === true &&
        commitDetailUnknown.row === false,
      `commits: the detail names the change request, says "none" when the producer found none, and says nothing when it had no answer (${JSON.stringify({ linked: commitDetailLinked, none: commitDetailNone, unknown: commitDetailUnknown })})`,
    ],
    [
      commitsLanding.mergeRows > 0 &&
        commitsLanding.mergeRows < commitsLanding.rows &&
        commitsLanding.mergeRowsWithCounts === 0 &&
        commitsLanding.mergeRowsCarryingCounts > 0 &&
        JSON.stringify(commitsLanding.defaultChips) === JSON.stringify(["main"]) &&
        (commitsLanding.tiles || []).includes("merges") &&
        ["branch", "merge"].every((option) => (commitsLanding.splitOptions || []).includes(option)) &&
        JSON.stringify([...(commitsLanding.mergeSeries || [])].sort()) === JSON.stringify(["commit", "merge"]) &&
        /on the default branch/.test(commitsLanding.branchHead || "") &&
        /^main/.test(commitsLanding.firstBranch || "") &&
        commitsLanding.defaultTags === 1 &&
        commitsLanding.toggle === "false",
      `commits: merges are named and the default branch is marked (${JSON.stringify(commitsLanding)})`,
    ],
    [
      commitsMergesHidden.mergeRows === 0 &&
        !(commitsMergesHidden.tiles || []).includes("merges") &&
        ["Top authors", "Top repos", "Top branches"].every(
          (title) => commitsLanding.railSums?.[title] > 0 && commitsMergesHidden.railSums?.[title] < commitsLanding.railSums[title],
        ) &&
        commitsMergesHidden.toggle === "true" &&
        commitsMergesHidden.stored === "true" &&
        / of /.test(commitsMergesHidden.count || "") &&
        commitsMergesHidden.count !== commitsLanding.count,
      `commits: hiding merges removes them from the list and from every ranked facet (${JSON.stringify(commitsMergesHidden)} from ${JSON.stringify({ count: commitsLanding.count, railSums: commitsLanding.railSums })})`,
    ],
    [
      commitsWideLargestPin.hasDetail === true &&
        commitsWideLargestPin.pressedRows === 1 && commitsWideLargestPin.selectedPaint === true &&
        commitsWideLargestPin.overviewScrolls === true &&
        Math.abs(commitsWideLargestPin.contextShort) <= 2 &&
        commitsWideLargestPin.dayPlotPx === commitsWidePanes.dayPlotPx &&
        commitsWideLargestPin.pageOverflow <= commitsPageOverflowBaseline,
      `commits: a Largest commits row pins that commit, and the overview scrolls under the detail rather than squeezing (${JSON.stringify(commitsWideLargestPin)})`,
    ],
    [
      (commitsRailWide.dayAxis || []).length >= 2 &&
        (commitsRailWide.dayAxis || []).every((label) => /^\d{2}-\d{2}$/.test(label)) &&
        /peak/.test(commitsRailWide.dayPeak || ""),
      `commits: the per-day strip carries a date axis and names its peak (axis=${JSON.stringify(commitsRailWide.dayAxis)}, meta=${JSON.stringify(commitsRailWide.dayPeak)})`,
    ],
    [
      commitsRailWide.rhythmLegendClipPx != null && commitsRailWide.rhythmLegendClipPx <= 0,
      `rhythm: the Less/More legend stays in view when the calendar is scrolled to its latest week (${commitsRailWide.rhythmLegendClipPx}px cut off)`,
    ],
    [
      commitsRailWide.shortNames > 0 && (commitsRailWide.brokenNames || []).length === 0,
      `rails: a one-word label under a vertical bar is not wrapped or clipped mid-word (${JSON.stringify(commitsRailWide.brokenNames)} of ${commitsRailWide.shortNames})`,
    ],
    [
      itemsMountedEmpty === true &&
        itemsGapAfterRemount.found === true &&
        itemsGapAfterRemount.token > 0 &&
        Math.abs(itemsGapAfterRemount.gap - itemsGapAfterRemount.token) <= 1 &&
        itemsGapAfterRemount.published === `${itemsGapAfterRemount.gutterPx}px`,
      `items: the gap is right on a page that mounted with no list at all (mountedEmpty=${itemsMountedEmpty}, ${JSON.stringify(itemsGapAfterRemount)})`,
    ],
    [
      paintedGapOdd.length === 0 && paintedGaps.length === 3,
      `app: the gap a reader SEES beside a scrolling pane is the pane gap on every master-detail page (${JSON.stringify(paintedGaps)})`,
    ],
    [
      paneGapOdd.length === 0 && paneGaps.length === 10 && paneGapToken === "12px",
      `app: every pane gap resolves to the shared token (${paneGapToken}, ${paneGaps.length} panes, odd ${JSON.stringify(paneGapOdd)})`,
    ],
    [
      activityRowFit.rows > 0 &&
        activityRowFit.overflowing.length === 0 &&
        activityRowFit.wrappedTitles === 0 &&
        activityRowFit.rowHeight > 0 &&
        activityRowFit.rowHeight <= 64 &&
        JSON.stringify(activityRowFit.ratio) === JSON.stringify([36, 32, 32]),
      `activity: columns split 36/32/32 (the Commits laptop tier) and a compact two-line row fits its content (${JSON.stringify(activityRowFit)})`,
    ],
    [
      rankAvatarAffordance.found === true &&
        rankAvatarAffordance.tag === "A" &&
        rankAvatarAffordance.href.length > 0 &&
        rankAvatarAffordance.cursor === "pointer" &&
        rankAvatarAffordance.nativeTitle === null &&
        rankAvatarAffordance.hasTip === true &&
        rankAvatarAffordance.tipText.length > 0 &&
        rankAvatarAffordance.tipHiddenAtRest === true &&
        /^0s(,\s*0s)*$/.test(rankAvatarAffordance.tipDelay || "") &&
        // Unknown identities remain spans; known provider usernames can now
        // reconstruct their profile even without an observed URL.
        (rankAvatarAffordance.unlinkedTag === null || (rankAvatarAffordance.unlinkedTag === "SPAN" && rankAvatarAffordance.unlinkedCursor === "default")),
      `live: a rank avatar links to its profile and names itself through an instant tip (${JSON.stringify(rankAvatarAffordance)})`,
    ],
    [badTitleLinkHitTargets.length === 0, `app: provider title links only use their rendered text as the hit target (${JSON.stringify(titleLinkHitTargets)})`],
    // Live tab OFF by default: a hashless first open falls back to Activity with no Live tab in the bar.
    [(() => { try { const o = JSON.parse(liveOffLanding || "null"); return !!o && o.hasLiveTab === false && (o.hash || "").startsWith("#/activity") && liveSnapshotRequestsBeforeEnable === 0; } catch { return false; } })(), `app: Live tab is off by default — no Live tab, lands on Activity, no live snapshot probe (${liveOffLanding}, liveSnapshotRequests=${liveSnapshotRequestsBeforeEnable})`],
    // default entry: with Live enabled and pinned as the default, opening with no hash lands on Live.
    [has(defaultLandingHtml, "live-page") && has(defaultLandingHtml, "tab-on") && has(defaultLandingHtml, "Live"), "app: default route opens the configured default tab (Live, once enabled)"],
    [bootSplashServed && bootSplashRemoved === "gone", `app: cold-start boot splash renders in served HTML then is removed once ready (served=${bootSplashServed}, ${bootSplashRemoved})`],
    [scrollAutoHide.restHidden === true && scrollAutoHide.shownOnPageScroll === true && (scrollAutoHide.hasInner === false || scrollAutoHide.shownOnInnerScroll === true), `app: scrollbars stay hidden at rest and reveal the scroller on scroll (${JSON.stringify(scrollAutoHide)})`],
    [colorSchemeHints.colorScheme === "dark light" && colorSchemeHints.supportedColorSchemes === "dark light", `app: declares supported color schemes for mobile browsers (${JSON.stringify(colorSchemeHints)})`],
    [headerRefresh.title === "Symphony Board", `app: header uses product title (${headerRefresh.title || "empty"})`],
    [headerRefresh.hasButton === true && headerRefresh.label === "Refresh data", `app: header exposes a touch refresh button (${JSON.stringify(headerRefresh)})`],
    [headerRefresh.hasIdleAppIcon === true && headerRefresh.idleIconTag === "svg" && headerRefresh.idleIconViewBox === "0 0 1024 1024", `app: header refresh idles as the app SVG mark (${JSON.stringify(headerRefresh)})`],
    [headerRefresh.hasBusyRefreshGlyph === true && headerRefresh.restoredAppIcon === true, `app: header refresh shows glyph while loading then restores app icon (${JSON.stringify(headerRefresh)})`],
    [headerRefresh.clicked === true && headerRefresh.requestsAfter > headerRefresh.requestsBefore && headerRefresh.hashAfter === headerRefresh.hashBefore, `app: header refresh reloads data in place (${JSON.stringify(headerRefresh)})`],
    // page 1: the primary board fuses 2 status + 3 spotlight lanes into 5 columns
    [boardCards >= 5, `board: item cards rendered (${boardCards} >= 5)`],
    [boardKindIcons >= boardCards, `board: item kind renders as shared SVG icons (${boardKindIcons} icons for ${boardCards} cards)`],
    [has(boardHtml, "board-lanes"), "board: 5-column board rendered"],
    [boardCols >= 5, `board: >= 5 columns rendered (${boardCols})`],
    [JSON.stringify(boardTrackersLane.order) === JSON.stringify(["col-lane-trackers", "col-open", "col-closed", "col-lane-follow-up", "col-lane-pr"]), `board: columns run Trackers, Open, Closed, Follow-up, Change requests (${JSON.stringify(boardTrackersLane.order)})`],
    [!has(boardHtml, "col-in_progress") && !has(boardHtml, "col-trailing"), "board: retired In Progress / Trailing status columns are gone"],
    [boardTrackersLane.sub === "issues labeled workflow::tracking" && boardTrackersLane.foldedStates?.length >= 1 && boardTrackersLane.foldedStates.every((state) => state === "open"), `board: Trackers lane opens on open trackers only (${JSON.stringify(boardTrackersLane)})`],
    [/^Closed \([1-9]\d*\)$/.test(boardTrackersLane.fold || "") && boardTrackersLane.foldExpanded === "false" && boardTrackersLane.unfoldedStates?.length > boardTrackersLane.foldedStates?.length && boardTrackersLane.unfoldedStates.slice(boardTrackersLane.foldedStates.length).every((state) => state !== "open"), `board: closed trackers stay folded behind a count until toggled (${JSON.stringify(boardTrackersLane)})`],
    [boardTrackerCard.title === "Add incremental sync cadence" && JSON.stringify(boardTrackerCard.badges) === JSON.stringify(["1/3 done", "blocked: 1"]) && boardTrackerCard.programRowsElsewhere === 0, `board: tracker card shows program progress, in the Trackers lane only (${JSON.stringify(boardTrackerCard)})`],
    [JSON.stringify(boardTrackerCard.ready) === JSON.stringify(["Investigate rate-limit handling"]) && JSON.stringify(boardTrackerCard.readyHrefs) === JSON.stringify(["https://github.com/sympoies/symphony-board/issues/7"]), `board: tracker card names the children that can start next (${JSON.stringify(boardTrackerCard)})`],
    [boardTrackerCard.graphHref === `#/graph?focus=${encodeURIComponent("github:github.com|ISSUE_c")}`, `board: tracker card's graph link focuses the tracker (${boardTrackerCard.graphHref})`],
    [JSON.stringify(boardPinnedTracker.trackers) === JSON.stringify(["Add incremental sync cadence"]) && boardPinnedTracker.trackerBadges?.[0] === "1/3 done" && boardPinnedTracker.trackerFold === "", `board: an open tracker outside the range stays in the Trackers lane; a closed one does not (${JSON.stringify(boardPinnedTracker)})`],
    [boardPinnedTracker.statusTitles?.length === 1 && !boardPinnedTracker.statusTitles.includes("Add incremental sync cadence") && boardPinnedTracker.otherLaneTitles?.length === 0 && boardPinnedTracker.openCount === "0" && /^showing 1 of 1 items/.test(boardPinnedTracker.showing || "") && /ITEMS\s+total 1\s+STATE\s+closed 1\b/.test(boardPinnedTracker.stats || "") && !/\bother\b/.test(boardPinnedTracker.stats || ""), `board: a pinned tracker stays out of the status columns, the other lanes, and the counts (${JSON.stringify(boardPinnedTracker)})`],
    [has(boardHtml, "col-lane-pr"), "board: change request spotlight lane present"],
    [boardKindLabelSummary.label === "Change requests" && boardKindLabelSummary.sub === "open change requests", `board: change request spotlight lane uses neutral visible label and hint (${JSON.stringify(boardKindLabelSummary)})`],
    [boardKindLabelSummary.states?.length >= 1 && boardKindLabelSummary.states.every((state) => state === "open"), `board: change request spotlight lane lists open change requests only (${JSON.stringify(boardKindLabelSummary.states)})`],
    [!has(boardHtml, "PR/MR"), "board: no PR/MR label remains in board markup"],
    [boardPaneLayout.fillsViewport === true, `board: lane height fills to the same viewport bottom gutter as list tabs (${JSON.stringify(boardPaneLayout)})`],
    [boardPaneLayout.readableColumns === true, `board: full board keeps readable column widths whether or not all lanes fit (${JSON.stringify(boardPaneLayout)})`],
    [boardCardChrome.found === true && boardCardChrome.badgeStartsAfterIcon === true && boardCardChrome.titleStartsAfterIcon === true, `board: card SVG kind icon sits in the same fixed rail as list rows (${JSON.stringify(boardCardChrome)})`],
    [sameRangeButtons(boardRangeButtons), `board: shared range quick presets rendered without all (${boardRangeButtons.join(", ")})`],
    [initialRangePending?.header && initialRangePending?.tabs && initialRangePending?.rangeControls && initialRangePending?.contentRetained, `board: a range refetch keeps app chrome + loaded content mounted, no full-screen reload (${JSON.stringify(initialRangePending)})`],
    [Object.values(uncoveredOffline).every((view) => view.headline === "You're offline." && view.retry === "Retry now" && view.header && view.tabs > 1 && view.rangeControls && !view.page && !view.counts && view.rows === 0), `range view: offline, a range that the loaded data does not cover shows the error and Retry, and no counts (${JSON.stringify(uncoveredOffline)})`],
    [coveredOffline.page && coveredOffline.rows === 6 && coveredOffline.headline.startsWith("You're offline — showing cached data"), `range view: offline, a shorter range inside the loaded data keeps its rows and the banner (${JSON.stringify(coveredOffline)})`],
    [uncoveredServerError.headline === "Symphony Board hit an error." && !uncoveredServerError.page && uncoveredRetriedRows === 8, `range view: Retry loads the range that was not covered (${uncoveredRetriedRows} rows, ${JSON.stringify(uncoveredServerError)})`],
    [focusedGraphAfterFailure.page && focusedGraphAfterFailure.retry === "Retry now", `range view: a focused graph item stays after a failed range load (${JSON.stringify(focusedGraphAfterFailure)})`],
    [!uncoveredBeforeNextRange.page && nextRangePending.page && nextRangePending.rows === 8, `range view: the old rows stay while another range loads after a failed one (${JSON.stringify({ uncoveredBeforeNextRange, nextRangePending })})`],
    [fileAuthorityUpload.input === true && fileAuthorityVisible?.sentinel === true && fileAuthorityAfterPending.sentinel === true && fileAuthorityAfterPending.hasBoardCard === true, `board: uploaded file env stays authoritative over a pending server reload (${JSON.stringify({ fileAuthorityUpload, fileAuthorityVisible, fileAuthorityAfterPending })})`],
    [activityDailyAfterFileUpload === activityDailyBeforeFileUpload, `board: uploaded range contract does not fetch server /api/activity-daily (${activityDailyBeforeFileUpload} -> ${activityDailyAfterFileUpload})`],
    [fileGraphFallback.requestDelta === 0 && fileGraphFallback.labelled === true && fileGraphFallback.hasFocusedList === true, `graph: uploaded local-file focus uses explicit one-hop fallback without an API request (${JSON.stringify(fileGraphFallback)})`],
    [boardThisWeekClick.hash?.includes("preset=this-week") && JSON.stringify(boardThisWeekClick.active) === JSON.stringify(["this week"]), `board: clicking this week preserves this week as the only active preset (${boardThisWeekClick.hash || "empty"})`],
    [has(boardNarrowHtml, "range 2026-06-10 to 2026-06-10"), "board: custom range label rendered after API projection"],
    [hasStatText(boardInitialStats, "scope board window"), "board: stats are labelled as board-window scoped"],
    [Number.isFinite(boardInitialTotal) && boardNarrowTotal < boardInitialTotal, `board: scoped stats change when range narrows (${boardInitialTotal} -> ${boardNarrowTotal})`],
    // provider source marks: the sample contract carries both github + gitlab
    [has(boardHtml, 'aria-label="GitHub"'), "board: GitHub source mark rendered"],
    [has(boardHtml, 'aria-label="GitLab"'), "board: GitLab source mark rendered"],
    // repo/source highlight color: the sample carries a source color + a repo
    // color, so coloured repos render the left-bar `card-accent`
    [has(boardHtml, "card-accent"), "board: repo/source highlight bar rendered (card-accent)"],
    [boardTimeOrder.count >= 1 && boardTimeOrder.ok, `board: timestamps render updated before created (${boardTimeOrder.count})`],
    [boardFacetInitial.hasGroup === true, "board: route-backed facet Controls render a kind group"],
    [boardFacetInitial.anyOn === false && boardFacetInitial.hashHasIkind === false, "board: no kind chip is active before selection"],
    [boardFacetOn.chipOn === true && boardFacetOn.chipText === boardFacetInitial.value && boardFacetOn.onCount === 1 && /[?&]ikind=/.test(boardFacetOn.hash || ""), `board: a kind chip lights up and writes ikind to the route (${boardFacetOn.hash})`],
    [graphFacetCarry.hash.startsWith("#/graph") && /[?&]ikind=/.test(graphFacetCarry.hash || "") && graphFacetCarry.chipOn === true && graphFacetCarry.chipText === boardFacetInitial.value, `board: the shared item lens carries across the tab hop to graph (${graphFacetCarry.hash})`],
    [boardReviewInitial.hasGroup === true && (boardReviewInitial.chips || []).includes("unresolved") && (boardReviewInitial.chips || []).includes("has threads") && boardReviewInitial.anyOn === false && boardReviewInitial.hashHasIreview === false, `board: review-thread lens renders its chips, none active on a fresh board (${(boardReviewInitial.chips || []).join(", ")})`],
    [boardReviewOn.chipOn === true && boardReviewOn.chipText === "unresolved" && /[?&]ireview=unresolved/.test(boardReviewOn.hash || ""), `board: the 'unresolved' review chip lights up and writes ireview to the route (${boardReviewOn.hash})`],
    [portraitMissing.length === 0, `portrait: all page roots render at phone/tablet presets (${portraitMissing.map((r) => `${r.preset}:${r.page}`).join(", ") || "ok"})`],
    [portraitOverflow.length === 0, `portrait: app shell avoids page-level horizontal overflow (${portraitOverflow.map((r) => `${r.preset}:${r.page}+${r.overflow}px`).join(", ") || "ok"})`],
    [phoneBoard.boardSelectorVisible === true && phoneBoard.visibleBoardColumns === 1, `portrait: phone board uses one selected lane (${phoneBoard.visibleBoardColumns || 0} visible, selector=${phoneBoard.boardSelectorVisible})`],
    [tabletBoard.boardSelectorVisible === false && tabletBoard.visibleBoardColumns >= 4, `portrait: tablet board keeps multi-lane access without the phone selector (${tabletBoard.visibleBoardColumns || 0} columns)`],
    [tabletGraph.graphStacked === true && tabletGraph.graphListPresent === true && tabletGraph.graphCanvasPresent === true, `portrait: tablet graph stacks both the list and the canvas (stacked=${tabletGraph.graphStacked}, list=${tabletGraph.graphListPresent}, canvas=${tabletGraph.graphCanvasPresent})`],
    [phoneGraph.graphViewTogglePresent === true && phoneGraph.graphViewActiveTab === "List" && phoneGraph.graphListPresent === true && phoneGraph.graphCanvasPresent === false, `portrait: phone graph defaults to the list behind a List/Graph toggle (active=${phoneGraph.graphViewActiveTab}, list=${phoneGraph.graphListPresent}, canvas=${phoneGraph.graphCanvasPresent})`],
    [phoneGraph.graphKindToggleCount === 3 && phoneGraph.graphKindToggleMaxHeight > 0 && phoneGraph.graphKindToggleMaxHeight <= 31, `portrait: phone graph side-list kind toggles stay compact (${JSON.stringify({ count: phoneGraph.graphKindToggleCount, height: phoneGraph.graphKindToggleMaxHeight, width: phoneGraph.graphKindToggleMaxWidth })})`],
    [phoneGraphCanvas.activeTab === "Graph" && phoneGraphCanvas.canvasPresent === true && phoneGraphCanvas.listPresent === false && phoneGraphCanvas.hashHasGraph === true, `portrait: phone graph Graph tab swaps in the canvas and drops the list (${JSON.stringify(phoneGraphCanvas)})`],
    [phoneGraphFocusInList.activeTab === "List" && phoneGraphFocusInList.inFocusView === true && phoneGraphFocusInList.relatedShown === true && phoneGraphFocusInList.canvasPresent === false && phoneGraphFocusInList.hashHasFocus === true, `portrait: phone graph focusing an item stays in the list's focus view, no auto-switch to canvas (${JSON.stringify(phoneGraphFocusInList)})`],
    [portraitRepos.every((r) => r.repoCompact === true), "portrait: repo analytics switches away from the wide table"],
    [phoneRepoAnalyticsLayout.found === true && phoneRepoAnalyticsLayout.gridColumns >= 4 && phoneRepoAnalyticsLayout.primaryCount === 4 && phoneRepoAnalyticsLayout.secondaryCount === 6 && phoneRepoAnalyticsLayout.primarySameRow === true && phoneRepoAnalyticsLayout.primaryCentered === true && phoneRepoAnalyticsLayout.secondaryCompact === true && phoneRepoAnalyticsLayout.secondaryReadable === true && phoneRepoAnalyticsLayout.secondaryTight === true && phoneRepoAnalyticsLayout.secondaryGrouped === true && phoneRepoAnalyticsLayout.trendReadable === true && phoneRepoAnalyticsLayout.actorsCompact === true && phoneRepoAnalyticsLayout.qualityInHeader === true && phoneRepoAnalyticsLayout.qualityCellHidden === true && phoneRepoAnalyticsLayout.rowHeight <= 290, `portrait: repo analytics uses compact mobile cards (${JSON.stringify(phoneRepoAnalyticsLayout)})`],
    [phoneFilterPages.every((r) => r.filterButtonVisible === true && r.filterGroupsCollapsed === true), `portrait: phone facet filters start collapsed behind a button (${phoneFilterPages.map((r) => `${r.page}:button=${r.filterButtonVisible},collapsed=${r.filterGroupsCollapsed}`).join("; ")})`],
    [phoneFilterPages.length > 0 && phoneFilterPages.every((r) => r.fileLoadHidden === true), `portrait: phone hides the rarely-used local file loader (${phoneFilterPages.map((r) => `${r.page}:hidden=${r.fileLoadHidden}`).join("; ")})`],
    [phoneHeaderPages.length > 0 && phoneHeaderPages.every((r) => r.headerSourcesCount === 0 && r.headerSyncToggle === true && r.headerHeight > 0 && r.headerHeight <= 40), `portrait: phone header is one row with a sync status button and no inline source chips (${phoneHeaderPages.map((r) => `${r.page}:chips=${r.headerSourcesCount},toggle=${r.headerSyncToggle},height=${r.headerHeight}`).join("; ")})`],
    [phoneContentPages.every((r) => r.primarySurfaceTop > 0 && r.primarySurfaceTop <= 360), `portrait: phone primary content starts in the first screen (${phoneContentPages.map((r) => `${r.page}:top=${r.primarySurfaceTop}`).join("; ")})`],
    [phoneRangePages.every((r) => r.rangeControlsVisible === true), "portrait: phone keeps date range controls visible"],
    [phoneRangeLayout.found === true && phoneRangeLayout.sameWrapWidth === true && phoneRangeLayout.fullWidthRows === true, `portrait: phone date range inputs use equal full-width rows (${JSON.stringify(phoneRangeLayout)})`],
    [phoneSearchDisclosure.sheetVisible === true && phoneSearchDisclosure.sheetTitle === "Search" && phoneSearchDisclosure.inputVisible === true && phoneSearchDisclosure.inputHeight >= 34 && phoneSearchDisclosure.inputHeight <= 52 && phoneSearchDisclosure.sheetHeight <= 150 && Math.abs((phoneSearchDisclosure.primaryTopDuring || 0) - (phoneActiveFilterDisclosureBefore.primaryTopBefore || 0)) <= 4, `portrait: mobile search sheet uses one compact input without pushing feed (${JSON.stringify(phoneSearchDisclosure)})`],
    [phoneActiveFilterDisclosure.hasButton === true && phoneActiveFilterDisclosure.buttonVisible === true && /1 active/.test(phoneActiveFilterDisclosure.buttonText || "") && phoneActiveFilterDisclosure.groupsHidden === true && phoneActiveFilterDisclosure.rangeVisible === true && phoneActiveFilterDisclosure.searchVisible === false && phoneActiveFilterDisclosure.groupsVisible === true && phoneActiveFilterDisclosure.activeChipVisible === true && phoneActiveFilterDisclosure.rangeDisclosureHeight > 0 && phoneActiveFilterDisclosure.rangeDisclosureHeight <= 48, `portrait: active phone filters open without keeping search inline (${JSON.stringify(phoneActiveFilterDisclosure)})`],
    [phoneActiveFilterDisclosure.sheetVisible === true && phoneActiveFilterDisclosure.sheetCount === 1 && phoneActiveFilterDisclosure.sheetTitle === "Filters" && Math.abs((phoneActiveFilterDisclosure.primaryTopAfter || 0) - (phoneActiveFilterDisclosure.primaryTopBefore || 0)) <= 4, `portrait: mobile search/filter expansion opens one filter overlay sheet without pushing feed (${JSON.stringify(phoneActiveFilterDisclosure)})`],
    [phoneCommitsFilterDisclosure.hasButton === true && phoneCommitsFilterDisclosure.buttonVisible === true && phoneCommitsFilterDisclosure.toolbarHidden === true && phoneCommitsFilterDisclosure.sheetVisible === true && phoneCommitsFilterDisclosure.sheetCount === 1 && phoneCommitsFilterDisclosure.sheetTitle === "Filters" && phoneCommitsFilterDisclosure.tabCount === 3 && phoneCommitsFilterDisclosure.activeTab === "Repo" && phoneCommitsFilterDisclosure.branchTabActive === "Branch" && phoneCommitsFilterDisclosure.repoInputVisible === false && phoneCommitsFilterDisclosure.repoInputFocused === false && phoneCommitsFilterDisclosure.branchSelectVisible === false && phoneCommitsFilterDisclosure.repoOptions >= 2 && phoneCommitsFilterDisclosure.visibleRepoOptions >= 1 && phoneCommitsFilterDisclosure.branchTabVisibleBranchOptions >= 3 && phoneCommitsFilterDisclosure.visibleBranchOptions === 0 && phoneCommitsFilterDisclosure.repoPickHashHasRepo === true && phoneCommitsFilterDisclosure.repoPickSelectedRows === 1 && phoneCommitsFilterDisclosure.sheetHeight >= Math.round((phoneCommitsFilterDisclosure.viewportHeight || 0) * 0.45) && Math.abs((phoneCommitsFilterDisclosure.primaryTopAfter || 0) - (phoneCommitsFilterDisclosure.primaryTopBefore || 0)) <= 4, `portrait: mobile commits filters open a repo-first sheet mode without keyboard/native popups or pushing feed (${JSON.stringify(phoneCommitsFilterDisclosure)})`],
    // The feed takes everything below its own top and STOPS at the viewport
    // bottom, the same contract every other content pane follows
    // (pane-height.ts). It used to take a flat 74dvh, which on a phone ran ~130px
    // past the bottom edge; asserting a fixed fraction of the viewport would now
    // be asserting that overhang back.
    [phoneActivity.activityViewTogglePresent === true && phoneActivity.activityViewActiveTab === "Feed" && phoneActivity.activityListPresent === true && phoneActivity.activityHeatmapPresent === false && phoneActivity.activityListHeight > Math.round(phoneActivity.viewportHeight * 0.45) && phoneActivity.activityListBottomGap !== null && phoneActivity.activityListBottomGap >= 0 && phoneActivity.activityListBottomGap <= 40, `portrait: phone activity defaults to a records feed that fills to the viewport bottom behind a Feed/Overview toggle (active=${phoneActivity.activityViewActiveTab}, feed=${phoneActivity.activityListHeight || 0}px/${phoneActivity.viewportHeight || 0}px, bottomGap=${phoneActivity.activityListBottomGap}, heatmap=${phoneActivity.activityHeatmapPresent})`],
    [phoneActivityOverview.activeTab === "Overview" && phoneActivityOverview.heatmapPresent === true && phoneActivityOverview.listPresent === false && phoneActivityOverview.heatmapScrolledToLatest === true && phoneActivityOverview.hashHasOverview === true, `portrait: phone activity Overview tab swaps in the rhythm heatmap, scrolled to the latest dates (${JSON.stringify(phoneActivityOverview)})`],
    [phoneActivity.activityRowsNotClipped === true, `portrait: phone activity rows fit their content without clipping (rows=${phoneActivity.activityRowsNotClipped})`],
    [portraitCommits.length > 0 && portraitCommits.every((r) => r.commitRowCount > 0 && r.commitRowsWithinSlot === true && r.commitRefChipsSingleLine === true), `portrait: commit rows stay within their virtualized slot with a long branch chip (${portraitCommits.map((r) => `${r.preset}:rows=${r.commitRowCount},withinSlot=${r.commitRowsWithinSlot},chip1line=${r.commitRefChipsSingleLine},maxBody=${r.commitMaxBodyHeight},minSlot=${r.commitMinSlotHeight}`).join("; ")})`],
    [phoneRangeCollapsePages.length > 0 && phoneRangeCollapsePages.every((r) => r.rangeDisclosureVisible === true && r.rangeFieldsCollapsed === true), `portrait: phone collapses the date range behind a disclosure on every content page (${phoneRangeCollapsePages.map((r) => `${r.page}:disclosure=${r.rangeDisclosureVisible},collapsed=${r.rangeFieldsCollapsed}`).join("; ")})`],
    [phoneFilterPages.length > 0 && phoneFilterPages.every((r) => r.filterDisclosureCompact === true), `portrait: phone facet disclosure uses the compact toolbar summary chrome (${phoneFilterPages.map((r) => `${r.page}:compact=${r.filterDisclosureCompact}`).join("; ")})`],
    [phoneStatsPages.length > 0 && phoneStatsPages.every((r) => r.statsDisclosureVisible === true && r.statsBodyCollapsed === true), `portrait: phone collapses the read-only stat summary behind a disclosure by default (${phoneStatsPages.map((r) => `${r.page}:disclosure=${r.statsDisclosureVisible},collapsed=${r.statsBodyCollapsed}`).join("; ")})`],
    [phoneGraph.graphLegendTucked === true && phoneGraph.statsBodyCollapsed === true, `portrait: phone graph tucks the legend + hint inside the collapsed stats disclosure (tucked=${phoneGraph.graphLegendTucked}, collapsed=${phoneGraph.statsBodyCollapsed})`],
    [phoneCommits.length > 0 && phoneCommits.every((r) => r.commitsFilterDisclosureVisible === true && r.commitsToolbarCollapsed === true), `portrait: phone commits collapses the repo + branch filters behind a disclosure by default (${phoneCommits.map((r) => `disclosure=${r.commitsFilterDisclosureVisible},collapsed=${r.commitsToolbarCollapsed}`).join("; ")})`],
    // page 2: the relationship graph mounts and the lazy chunk loads
    [has(graphHtml, "graph-page"), "graph: page rendered"],
    [/showing \d+ nodes/.test(graphHtml), "graph: node/link count shown"],
    [/react-flow__node/.test(graphHtml), "graph: React Flow card nodes rendered (DOM)"],
    [graphNodeTimeOrder.count >= 1 && graphNodeTimeOrder.ok, `graph: node timestamps render updated before created (${graphNodeTimeOrder.count})`],
    [sameRangeButtons(graphRangeButtons), `graph: shared range quick presets rendered without all (${graphRangeButtons.join(", ")})`],
    [hasStatText(graphInitialStats, "scope graph window"), "graph: stats are labelled as graph-window scoped"],
    [Number.isFinite(graphInitialTotal) && graphNarrowTotal < graphInitialTotal, `graph: scoped stats change when range narrows (${graphInitialTotal} -> ${graphNarrowTotal})`],
    [graphPaneLayout.found === true && graphPaneLayout.heightsMatch === true && graphPaneLayout.listMatchesBoardLane === true && graphPaneLayout.fillsViewport === true, `graph: side list matches Board lane width and shares the canvas viewport height (${JSON.stringify(graphPaneLayout)})`],
    [graphBoardWidthSamples.length === 2 && graphBoardWidthSamples.every((sample) => sample.matches === true), `graph: Board/Graph width parity holds across desktop clamp regimes (${JSON.stringify(graphBoardWidthSamples)})`],
    [JSON.stringify(graphKindLabelSummary.sideKindLabels || []) === JSON.stringify(["all", "issue", "change request"]), `graph: side-list kind toggles use neutral change request label (${(graphKindLabelSummary.sideKindLabels || []).join(", ") || "none"})`],
    [JSON.stringify(graphKindLabelSummary.mentionLabels || []) === JSON.stringify(["all", "issues", "change requests"]), `graph: mention target toggles use neutral change request label (${(graphKindLabelSummary.mentionLabels || []).join(", ") || "none"})`],
    // relation type toggles, the per-type legend, and the program view
    [
      JSON.stringify(graphTypeDefault.toggles) === JSON.stringify([["closes", true], ["blocks", true], ["parent", true], ["mentions", false]]),
      `graph: one toggle per loaded relation type, every type on but mentions (${JSON.stringify(graphTypeDefault.toggles)})`,
    ],
    [
      graphTypeMentionsOn.links === graphTypeDefault.links + 1 &&
        graphTypeParentOff.links < graphTypeDefault.links &&
        graphTypeBothOff.links < graphTypeParentOff.links &&
        graphTypeRestored.links === graphTypeDefault.links,
      `graph: each relation type toggle changes the drawn links (${graphTypeToggleStates.map((state) => `${state.step}: ${state.links}`).join(", ")})`,
    ],
    [
      JSON.stringify(graphTypeDefault.legend) === JSON.stringify(["closes", "blocks", "parent"]) &&
        JSON.stringify(graphTypeMentionsOn.legend) === JSON.stringify(["closes", "blocks", "parent", "mentions"]) &&
        JSON.stringify(graphTypeBothOff.legend) === JSON.stringify(["closes"]) &&
        JSON.stringify(graphTypeDefault.lifecycleKeys) === JSON.stringify(["declared", "fulfilled", "broken"]),
      `graph: the legend keys the relation types on the canvas and keeps the closes lifecycle colours (${JSON.stringify(graphTypeToggleStates.map((state) => [state.step, state.legend]))})`,
    ],
    [
      graphProgram.head?.includes("Add incremental sync cadence") && graphProgram.head?.includes("1/3 done") && !!graphProgram.headTitleHref &&
        !graphProgram.nodeIds?.includes("ISSUE_c") && graphProgram.target === 0 && /program/.test(graphProgram.showing || ""),
      `graph: a focused tracker is the program view's header, not a node (${JSON.stringify({ head: graphProgram.head, nodeIds: graphProgram.nodeIds, showing: graphProgram.showing })})`,
    ],
    [
      JSON.stringify((graphProgram.children || []).map((child) => `${child.id}:${child.status}`)) === JSON.stringify(["ISSUE_a:done", "ISSUE_e:ready", "ISSUE_UNTRACKED_99:blocked"]) &&
        (graphProgram.children || []).every((child, index, all) => index === 0 || child.left > all[index - 1].left + 100) &&
        (graphProgram.children || []).every((child) => (child.marker || "").includes(child.status)),
      `graph: program children sit left to right in dependency order, each with its status marker (${JSON.stringify(graphProgram.children)})`,
    ],
    [
      graphProgram.children?.[2]?.untracked === true && graphProgram.children?.[2]?.title === "ISSUE_UNTRACKED_99" &&
        JSON.stringify(graphProgram.attached) === JSON.stringify(["PR_b", "PR_f"]) && graphProgram.edges === 5 &&
        JSON.stringify(graphProgram.legend) === JSON.stringify(["closes", "blocks"]) && graphProgram.statusKey?.length === 4,
      `graph: the program view draws blocks and closes only, attaches change requests, and keys the statuses (${JSON.stringify({ attached: graphProgram.attached, edges: graphProgram.edges, legend: graphProgram.legend, statusKey: graphProgram.statusKey, untracked: graphProgram.children?.[2] })})`,
    ],
    [
      graphProgram.requests?.length === 1 && /[?&]scope=program(&|$)/.test(graphProgram.requests[0]) && !/[?&]depth=/.test(graphProgram.requests[0]) &&
        !/scope=/.test(graphProgram.hash || "") && graphProgram.depthControls === 0 && /^program · /.test(graphProgram.load || ""),
      `graph: a loaded tracker requests its program scope once (${JSON.stringify({ requests: graphProgram.requests, hash: graphProgram.hash, load: graphProgram.load })})`,
    ],
    [
      /[?&]scope=neighborhood(&|$)/.test(graphProgramNeighborhood.hash || "") && graphProgramNeighborhood.nodeIds?.includes("ISSUE_c") && graphProgramNeighborhood.target === 1 &&
        graphProgramNeighborhood.depthControls === 5 && graphProgramNeighborhood.legend?.includes("parent") && graphProgramNeighborhood.edgeLabels >= 1 &&
        JSON.stringify(graphProgramNeighborhood.scope) === JSON.stringify([["program", false], ["neighborhood", true]]),
      `graph: the view toggle switches a tracker to its route-backed neighbourhood (${JSON.stringify({ hash: graphProgramNeighborhood.hash, nodeIds: graphProgramNeighborhood.nodeIds, scope: graphProgramNeighborhood.scope })})`,
    ],
    [
      graphLoadedRange.length === 2 && (graphProgram.hash || "").includes(`from=${graphLoadedRange[0]}&to=${graphLoadedRange[1]}`),
      `graph: the focus checks keep the loaded range on the route (${JSON.stringify({ range: graphLoadedRange, hash: graphProgram.hash })})`,
    ],
    [
      graphProgramNeighborhoodReloaded.requests?.length === 1 && /[?&]depth=1(&|$)/.test(graphProgramNeighborhoodReloaded.requests[0]) && !/scope=/.test(graphProgramNeighborhoodReloaded.requests[0]),
      `graph: a reloaded focus requests its history once, after the contract is there (${JSON.stringify(graphProgramNeighborhoodReloaded.requests)})`,
    ],
    [
      graphProgramNeighborhoodReloaded.hash === graphProgramNeighborhood.hash && graphProgramNeighborhoodReloaded.target === 1 &&
        !/scope=/.test(graphProgramBack.hash || "") && graphProgramBack.children?.length === 3 && graphProgramBack.target === 0,
      `graph: the neighbourhood choice survives a reload and the toggle returns to the program (${JSON.stringify({ reloaded: graphProgramNeighborhoodReloaded.hash, back: graphProgramBack.hash })})`,
    ],
    [
      (graphProgram.childRelatedTitles || []).length === 2 && graphProgram.childRelatedTitles.every((title) => title && !title.includes("drawn in this view")),
      `graph: a program child's relation count does not blame the time window or relation filters for undrawn links (${JSON.stringify(graphProgram.childRelatedTitles)})`,
    ],
    [
      /[?&]scope=neighborhood(&|$)/.test(graphRefocusFrom) && decodeURIComponent(graphRefocusTo).includes("focus=github:github.com|ISSUE_e") && !/scope=/.test(graphRefocusTo),
      `graph: a node activated from a tracker's neighbourhood opens on its default view (${JSON.stringify({ from: graphRefocusFrom, to: graphRefocusTo })})`,
    ],
    [
      /[?&]istate=closed(&|$)/.test(graphProgramFaceted.hash || "") && graphProgramFaceted.head?.includes("1/3 done") && graphProgramFaceted.children?.length === 3 &&
        graphProgramFaceted.head?.includes("item filters do not apply to a program") && !graphProgram.head?.includes("item filters do not apply"),
      `graph: an item facet does not change a program, and the header says so (${JSON.stringify({ hash: graphProgramFaceted.hash, head: graphProgramFaceted.head, children: (graphProgramFaceted.children || []).length })})`,
    ],
    [
      graphProgramOldServer.requests?.length === 1 && /[?&]scope=program(&|$)/.test(graphProgramOldServer.requests[0]) && graphProgramOldServer.loadFallback === true &&
        graphProgramOldServer.load?.includes("showing the program from loaded items") && graphProgramOldServer.head?.includes("1/3 done") && graphProgramOldServer.depthControls === 0,
      `graph: against an older server a loaded tracker's program is drawn from the loaded items and labelled (${JSON.stringify({ requests: graphProgramOldServer.requests, load: graphProgramOldServer.load, head: graphProgramOldServer.head })})`,
    ],
    [
      twoStepProgramLoad(graphProgramUnloadedOldServer.requests) && graphProgramUnloadedOldServer.loadFallback === true &&
        graphProgramUnloadedOldServer.load?.includes("Could not load the program") && graphProgramUnloadedOldServer.load?.includes("showing it from the loaded neighborhood") &&
        graphProgramUnloadedOldServer.head?.includes("0/1 done") && graphProgramUnloadedOldServer.children?.length === 1 && graphProgramUnloadedOldServer.scope?.length === 2,
      `graph: when an older server rejects the program after the neighbourhood loaded, the neighbourhood is kept and labelled a fallback (${JSON.stringify({ requests: graphProgramUnloadedOldServer.requests, load: graphProgramUnloadedOldServer.load, head: graphProgramUnloadedOldServer.head })})`,
    ],
    [
      twoStepProgramLoad(graphProgramUnloaded.requests) &&
        graphProgramUnloaded.loadFallback === false && /^program · /.test(graphProgramUnloaded.load || "") && graphProgramUnloaded.head?.includes("0/1 done"),
      `graph: a tracker outside the loaded window loads its program after its neighbourhood shows its children (${JSON.stringify({ requests: graphProgramUnloaded.requests, load: graphProgramUnloaded.load, head: graphProgramUnloaded.head })})`,
    ],
    [
      graphHiddenChildren.requests?.length === 1 && /[?&]depth=1(&|$)/.test(graphHiddenChildren.requests[0]) && !/scope=/.test(graphHiddenChildren.requests[0]) &&
        graphHiddenChildren.head === "" && graphHiddenChildren.depthControls === 5 && graphHiddenChildren.scope?.length === 0 &&
        graphHiddenChildren.focusedCard === "Add incremental sync cadence" && /^1\/1 hops · 1 nodes · 0 links/.test(graphHiddenChildren.load || ""),
      `graph: a tracker whose children are all hidden opens as an ordinary neighbourhood, with one request (${JSON.stringify({ requests: graphHiddenChildren.requests, head: graphHiddenChildren.head, focusedCard: graphHiddenChildren.focusedCard, depthControls: graphHiddenChildren.depthControls, scope: graphHiddenChildren.scope, load: graphHiddenChildren.load })})`,
    ],
    [
      graphHiddenChildrenDeeper.requests?.length === 1 && /[?&]depth=2(&|$)/.test(graphHiddenChildrenDeeper.requests[0]) && !/scope=/.test(graphHiddenChildrenDeeper.requests[0]) &&
        /[?&]depth=2(&|$)/.test(graphHiddenChildrenDeeper.hash || "") && graphHiddenChildrenDeeper.head === "" && /\/2 hops · /.test(graphHiddenChildrenDeeper.load || ""),
      `graph: its depth buttons load the neighbourhood at the chosen depth (${JSON.stringify({ requests: graphHiddenChildrenDeeper.requests, hash: graphHiddenChildrenDeeper.hash, load: graphHiddenChildrenDeeper.load })})`,
    ],
    [
      rangelessItemFocus.hash?.includes("focus=github:github.com|ISSUE_a") && !/[?&](from|to)=/.test(rangelessItemFocus.hash) && rangelessItemFocus.activeCard !== "" &&
        rangelessItemFocus.ready === true && rangelessItemFocus.programHead === false,
      `graph: a focus link without a range survives its reload's own loads (${JSON.stringify(rangelessItemFocus)})`,
    ],
    [
      rangelessTrackerFocus.hash?.includes(`focus=${PROGRAM_TRACKER_REF}`) && !/[?&](from|to)=/.test(rangelessTrackerFocus.hash) && rangelessTrackerFocus.programHead === true &&
        rangelessTrackerFocus.programChildren === 3 && rangelessTrackerFocus.ready === true,
      `graph: a tracker focus link without a range reloads into its program view (${JSON.stringify(rangelessTrackerFocus)})`,
    ],
    [
      /[?&]ikind=/.test(rangelessFacetDrop.hash || "") && !/[?&]focus=/.test(rangelessFacetDrop.hash || "") && rangelessFacetDrop.programHead === false,
      `graph: a kind facet picked in focus that changes the listed items still drops the focus (${JSON.stringify(rangelessFacetDrop)})`,
    ],
    [
      fileGraphProgram.requestDelta === 0 && fileGraphProgram.head?.includes("1/3 done") && fileGraphProgram.attached === 2 &&
        JSON.stringify(fileGraphProgram.children) === JSON.stringify(["ISSUE_a:done", "ISSUE_e:ready", "ISSUE_UNTRACKED_99:blocked"]) &&
        fileGraphProgram.load?.includes("showing the program from loaded items"),
      `graph: without a server the program view is drawn from the loaded edges (${JSON.stringify(fileGraphProgram)})`,
    ],
    [
      /[?&]istate=closed(&|$)/.test(fileGraphProgramFaceted.hash || "") && fileGraphProgramFaceted.requestDelta === 0 && fileGraphProgramFaceted.head?.includes("1/3 done") &&
        fileGraphProgramFaceted.head?.includes("1 → ready") && fileGraphProgramFaceted.head?.includes("1 × blocked") && fileGraphProgramFaceted.head?.includes("item filters do not apply to a program") &&
        fileGraphProgramFaceted.load?.includes("showing the program from loaded items") && !fileGraphProgram.head?.includes("item filters do not apply"),
      `graph: an item facet does not change a program read from the loaded edges (${JSON.stringify(fileGraphProgramFaceted)})`,
    ],
    // graph side list: enriched cards + click-to-focus related view
    [graphCards >= 2, `graph: side-list cards rendered (${graphCards} >= 2)`],
    [graphListKindIcons >= graphCards, `graph: side-list item kind renders as shared SVG icons (${graphListKindIcons} icons for ${graphCards} cards)`],
    [graphListTimeOrder.count >= 1 && graphListTimeOrder.ok, `graph: side-list timestamps render updated before created (${graphListTimeOrder.count})`],
    [graphCardChrome.found === true && graphCardChrome.badgeStartsAfterIcon === true && graphCardChrome.titleStartsAfterIcon === true, `graph: side-list card SVG kind icon sits in the same fixed rail as list rows (${JSON.stringify(graphCardChrome)})`],
    [has(focusHtml, "graph-list-back"), "graph: focus view back button present"],
    [graphNeighborhoodRequestCount >= 2, `graph: focus loads canonical neighbourhood history (${graphNeighborhoodRequestCount} requests)`],
    [!has(focusHtml, "Second-hop smoke relation"), "graph: the default one-hop focus does not draw second-hop history"],
    [has(focusHtml, "rf-node-focused"), "graph: the selected focus node has distinct canvas styling"],
    [focusLocator.marker === "TARGET" && focusLocator.button === "Locate target card" && focusLocator.outlined === true && focusLocator.minimapTargets === 1 && focusLocator.themes?.length === 2 && focusLocator.themes.every((theme) => theme.matches), `graph: focused target uses its own theme-matched marker, outline, minimap cue, and locator (${JSON.stringify(focusLocator)})`],
    [minimapMeasurements.length === 8 && minimapMeasurements.every((m) => m.minimap && m.pane && !m.overlapsControls && !m.overlapsLocate && m.insidePane && m.allNodesInside), `graph: minimap stays inside the pane, clear of the zoom controls and Locate button, and shows the whole graph at every width (${JSON.stringify(minimapMeasurements)})`],
    [(() => {
      const at = (w) => minimapMeasurements.find((m) => m.width === w)?.minimap;
      const compactSizes = minimapMeasurements.filter((m) => m.width < 500 || m.height < 761).every((m) => m.minimap?.w === 112 && m.minimap?.h === 84);
      const base = at(1280);
      const large = [at(2560), at(3840)];
      return compactSizes && base?.w === 200 && base?.h === 150 && large.every((mm) => !!mm && mm.w > 200 && mm.w <= 360 && mm.h <= 270 && Math.abs(mm.w * 3 - mm.h * 4) <= 4);
    })(), `graph: desktop minimap scales with the pane (200x150 at 1280, larger but at most 360x270 at 2560/3840, 4:3) and phones keep 112x84 (${JSON.stringify(minimapMeasurements.map((m) => [m.width, m.height, m.pane?.w, m.minimap?.w, m.minimap?.h]))})`],
    [phoneGraphMeasurements.length === 2 && phoneGraphMeasurements.every((m) => m.share != null && m.share >= 0.6 && m.headerRows <= 40 && m.focusCaptions === 0 && m.summaryRows === 1 && m.inlineGraphControls === 0 && m.headerChips === 0 && /^depth 1 · \d+ nodes · \d+ links · (limited by|complete)/.test(m.statsHeadline) && /^all · depth 1 · Force$/.test(m.filtersSummary) && m.sheet?.depth === 5 && m.sheet?.layout === 2 && m.popover?.open === true && m.popover.chips > 0 && m.popover.insideViewport && m.popoverClosed === true && /^(Synced|Partial|Sync error|Syncing|Not synced)$/.test(m.syncToggle)), `graph: on short phone screens the focus-mode graph pane fills at least 60% of the viewport (${JSON.stringify(phoneGraphMeasurements)})`],
    [minimapMeasurements.filter((m) => m.width < 500 || m.height < 761).every((m) => m.areaRatio != null && m.areaRatio <= 0.12), `graph: phone minimap covers at most 12% of the graph pane (${JSON.stringify(minimapMeasurements.map((m) => [m.width, m.height, m.areaRatio]))})`],
    [focusLocated.found === true && Math.abs(focusLocated.zoom - 1) < 0.05 && Math.abs(focusLocated.dx) < 40 && Math.abs(focusLocated.dy) < 40, `graph: Locate target restores readable zoom and centers the focused card (${JSON.stringify(focusLocated)})`],
    [absentFocusLocator.focused === true && absentFocusLocator.graphNodes > 0 && absentFocusLocator.locator === 0 && absentFocusLocator.markers === 0 && absentFocusLocator.minimapTargets === 0, `graph: a missing focus falls back to a usable graph without an inert locator or target marker (${JSON.stringify(absentFocusLocator)})`],
    [/^\d+$/.test(graphFocusSearch) && focusSearchState.query === graphFocusSearch && focusSearchState.disabled === true && focusSearchState.labelled === true && focusRouteQuery === graphFocusSearch, `graph: focus preserves but suspends a non-empty locating search (${JSON.stringify({ graphFocusSearch, focusRouteQuery, focusSearchState })})`],
    [graphDelayRejection.status === 400 && graphDelayRejection.body?.error === "invalid_delay_ms" && graphDelayRejection.body?.graphNeighborhoodDelayMs === 0, `graph: smoke delay control rejects untrusted timer duration (${JSON.stringify(graphDelayRejection)})`],
    [/[?&]depth=1(?:&|$)/.test(focusRoute), `graph: focused route persists the default one-hop bound (${focusRoute})`],
    [focusDepthButtons.length === 5 && focusDepthButtons.map((button) => button.text).join(",") === "1,2,3,4,5" && focusDepthButtons[0]?.active === true, `graph: focus exposes 1-5 hop controls with 1 active (${JSON.stringify(focusDepthButtons)})`],
    [has(focusHtml, "1/1 hops") && has(focusHtml, "limited by depth"), "graph: focus reports the default one-hop boundary"],
    [graphNeighborhoodRequestUrls.some((url) => url.includes("mentions=all")), `graph: focused history requests recursively expanding mentions (${JSON.stringify(graphNeighborhoodRequestUrls)})`],
    [/[?&]depth=3(?:&|$)/.test(graphDepthRefetchRoute) && has(graphDepthRefetchHtml, "Second-hop smoke relation depth 3"), `graph: changing depth refetches canonical history and persists the route (${graphDepthRefetchRoute})`],
    [graphStaleDelayControl.status === 200 && graphStaleDelayControl.body?.graphNeighborhoodDelayDepth === 2 && graphStaleDelayControl.body?.graphNeighborhoodDelayMs === 700 && /[?&]depth=4(?:&|$)/.test(graphStaleRace.hash || "") && /2\/4 hops/.test(graphStaleRace.status || "") && graphStaleRace.hasDepth4 === true && graphStaleRace.hasDepth2 === false, `graph: a confirmed delayed stale depth response cannot replace the latest topology (${JSON.stringify({ graphStaleDelayControl, graphStaleRace })})`],
    [graphLimitResults.length === 3 && graphLimitResults.every((result) => result.shown === true), `graph: all safety truncation reasons are explicit (${JSON.stringify(graphLimitResults)})`],
    [graphNetworkFallback.labelled === true && graphNetworkFallback.hasFocusedList === true && graphNetworkFallback.hasDirectRelation === true, `graph: operational API failure preserves the focused one-hop fallback (${JSON.stringify(graphNetworkFallback)})`],
    [focusMembershipChain.found === true && focusMembershipChain.iid !== graphFocusSearch && focusMembershipState.activeIid === focusMembershipChain.iid && focusMembershipState.activeOffWindow === false && focusMembershipState.hasOffWindowNote === false, `graph: chained focus membership ignores search without false off-window metadata (${JSON.stringify({ focusMembershipChain, focusMembershipState })})`],
    [hasStatText(focusStats, "scope focus"), "graph: focus stats are labelled separately from overview"],
    [/\d+ related item/.test(focusHtml), "graph: focus view related-items header shown"],
    [/glc-rel-type/.test(focusHtml), "graph: focus view lists related items (relation tag)"],
    [has(toggleOffHtml, "graph-list-search") && !has(toggleOffHtml, "graph-list-back") && toggleOffSearchState.query === graphFocusSearch && toggleOffSearchState.disabled === false && toggleOffSearchState.narrowed === true && new URLSearchParams(toggleOffSearchState.hash.split("?")[1] || "").get("q") === graphFocusSearch, `graph: re-clicking focus resumes the locating search (${JSON.stringify(toggleOffSearchState)})`],
    [/[?&]depth=1(?:&|$)/.test(rememberedDepthState.hash || "") && /1\/1 hops/.test(rememberedDepthState.status || "") && rememberedDepthState.activeDepth === "1", `graph: focus depth remains 1 after toggling focus off and back on (${JSON.stringify(rememberedDepthState)})`],
    [has(backHtml, "graph-list-search") && backSearchState.query === graphFocusSearch && backSearchState.disabled === false && backSearchState.narrowed === true && new URLSearchParams(backSearchState.hash.split("?")[1] || "").get("q") === graphFocusSearch, `graph: back resumes the locating search (${JSON.stringify(backSearchState)})`],
    // graph side-list cards reuse the board card, so they pick up the highlight bar too
    [has(graphListHtml, "card-accent"), "graph: side-list highlight bar rendered (card-accent)"],
    [graphNotDrawnCueAbsent, "graph: side-list presentation omits the redundant not drawn cue"],
    [graphOffWindowState.activeBadge === true && graphOffWindowState.explanatoryNote === true, `graph: canonical focus outside the range renders the off-window badge and explanation (${JSON.stringify(graphOffWindowState)})`],
    [graphMentionFocusState.related === true && graphMentionFocusState.link === true && graphMentionFocusState.toggleAbsent === true && graphOverviewMentionsRestored === true && graphEnabledFocusToggleAbsent === true && graphOverviewMentionsEnabledRestored === true, `graph: mention-only focus draws its relation and preserves both overview mention choices (${JSON.stringify({ graphMentionFocusState, graphOverviewMentionsRestored, graphEnabledFocusToggleAbsent, graphOverviewMentionsEnabledRestored })})`],
    [graphForcePacking.components === graphForcePacking.expected && graphForcePacking.gapOk === true, `graph: Force packs all disconnected components with the component gap (${JSON.stringify(graphForcePacking)})`],
    [graphHierarchyPacking.components === graphHierarchyPacking.expected && graphHierarchyPacking.gapOk === true, `graph: Hierarchy packs all disconnected components with the component gap (${JSON.stringify(graphHierarchyPacking)})`],
    // ...and the chain-link relation count, but NOT the focus-in-graph head link
    // (the card body IS the focus target on this page).
    [graphListRelationCounts >= 1, `graph: side-list cards render the relation count (${graphListRelationCounts} >= 1)`],
    [graphListGraphLinks === 0, `graph: side-list cards do not render the focus-in-graph link (${graphListGraphLinks} === 0)`],
    // canvas nodes carry the chain-link count too — the FULL relation count
    // (what focusing reveals), not the windowed drawn-edge degree.
    [graphNodeRelationCounts >= 1, `graph: canvas nodes render the relation count (${graphNodeRelationCounts} >= 1)`],
    [graphNodeThreadCounts >= 1, `graph: canvas nodes render review-thread metrics like item cards (${graphNodeThreadCounts} >= 1)`],
    [graphNodeOverflows.length === 0, `graph: node content fits inside the node box (${graphNodeOverflows.length} overflowing: ${graphNodeOverflow})`],
    [graphCanvasPaneBg === "rgb(1, 22, 39)", `graph: canvas pane paints the --bg theme token, not ReactFlow's default grey (${graphCanvasPaneBg})`],
    // focusing suspends the time-range controls (the range is not a condition in
    // focus view); leaving focus re-enables them. The selection itself is kept —
    // only the styling/interactivity flips.
    [has(deepLinkHtml, "range-suspended"), "graph: focus suspends the time-range controls (range-suspended)"],
    [!has(backHtml, "range-suspended"), "graph: leaving focus re-enables the time-range controls"],
    // page 3: activity feed renders activity rows and shared filtering surfaces
    [has(activityHtml, "activity-page"), "activity: page rendered"],
    [activityFacetInitial.hasGroup === true, "activity: route-backed facet Controls render a kind group"],
    [(activityFacetInitial.kindChips || []).includes("change request") && !(activityFacetInitial.kindChips || []).includes("PR/MR") && !(activityFacetInitial.kindChips || []).includes("change_request"), `activity: kind chips use neutral change request wording (${(activityFacetInitial.kindChips || []).join(", ") || "none"})`],
    [activityFacetInitial.anyOn === false && activityFacetInitial.hashHasKind === false, "activity: no kind chip is active before any drill-down"],
    [activityFacetOn.chipOn === true && activityFacetOn.chipText === activityFacetInitial.value && activityFacetOn.onCount === 1, `activity: clicking a kind chip lights up that chip (${activityFacetOn.chipText})`],
    [/[?&]kind=/.test(activityFacetOn.hash || ""), `activity: the lit kind chip is written into the route (${activityFacetOn.hash})`],
    [activityFacetCleared.hashHasKind === false && activityFacetCleared.anyOn === false, "activity: clicking the active kind chip clears it from both route and chips"],
    [sameRangeButtons(activityRangeButtons), `activity: shared range quick presets rendered without all (${activityRangeButtons.join(", ")})`],
    [JSON.stringify(activityRangeInputs.types) === JSON.stringify(["text", "text"]) && JSON.stringify(activityRangeInputs.placeholders) === JSON.stringify(["YYYY/MM/DD", "YYYY/MM/DD"]) && /^\d{4}\/\d{2}\/\d{2}$/.test(activityRangeInputs.from || "") && /^\d{4}\/\d{2}\/\d{2}$/.test(activityRangeInputs.to || ""), `activity: range dates render as fixed YYYY/MM/DD text (${activityRangeInputs.from || "empty"} to ${activityRangeInputs.to || "empty"})`],
    [(activityRangeInputs.wrapWidths || []).length === 2 && activityRangeInputs.wrapWidths.every((width) => width >= 120 && width <= 150), `activity: range date fields stay compact (${(activityRangeInputs.wrapWidths || []).join(", ") || "none"}px)`],
    [activityRangeInputs.pickerButtons === 2 && activityDatePicker.open === true && activityDatePicker.days >= 28, `activity: range dates keep an app-rendered calendar picker (${activityRangeInputs.pickerButtons || 0} buttons, ${activityDatePicker.days || 0} days)`],
    [activityRows >= 4, `activity: rows rendered (${activityRows} >= 4)`],
    [new RegExp(`${ACTIVITY_SMOKE_ROWS + ACTIVITY_SMOKE_COMMENT_ROWS} in range`).test(activityCountText), `activity: large smoke feed count rendered (${activityCountText})`],
    [activityRows < 80, `activity: virtualized rows stay bounded (${activityRows} < 80)`],
    [has(activityHtml, "committed") && has(activityHtml, "merged") && has(activityHtml, "closed"), "activity: action badges rendered"],
    [has(activityHtml, ">abc12348<") && has(activityHtml, "Ship activity feed"), "activity: commit headline shows short sha and title"],
    [has(activityHtml, ">#13<") && has(activityHtml, "Fix flaky sync-engine test"), "activity: change request headline shows iid and title"],
    [has(activityHtml, "branch main") && has(activityListText, "111 → 222"), "activity: push row shows ref and commit range chip"],
    [
      activityDetailFollowing.present === true &&
        activityDetailFollowing.following === false &&
        activityDetailFollowing.aboveOverview === true &&
        activityDetailFollowing.selectedCount === 1 &&
        activityDetailFollowing.selectedTitle === activityDetailFollowing.rowTitles?.[0] &&
        /#14/.test(activityDetailFollowing.title) &&
        /#14/.test(activityDetailFollowing.target) &&
        /open/.test(activityDetailFollowing.target) &&
        activityDetailFollowing.labels >= 1 &&
        activityDetailFollowing.excerpt === "",
      `activity: a wide screen opens the newest event's detail above the overview, pinned, with its issue, state and labels, and no words for an issue comment (${JSON.stringify(activityDetailFollowing)})`,
    ],
    [
      activityDetailPinned.following === false &&
        activityDetailPinned.selectedCurrent === "true" &&
        activityDetailPinned.selectedTitle === activityDetailFollowing.rowTitles?.[1] &&
        /#15/.test(activityDetailPinned.title) &&
        activityDetailPinned.excerpt.startsWith("Cache the compiled pattern") &&
        /src\/loop\.ts:37/.test(activityDetailPinned.caption) &&
        activityDetailPinned.on === "src/loop.ts:37" &&
        activityDetailPinned.related > 0,
      `activity: clicking a review comment pins it and quotes the review thread's words, its file and line, and the item's other events (${JSON.stringify(activityDetailPinned)})`,
    ],
    [
      activityDetailClosed.present === false &&
        activityDetailClosed.selectedCount === 0 &&
        activityDetailRefollowed.present === true &&
        activityDetailRefollowed.following === true &&
        /#14/.test(activityDetailRefollowed.title),
      `activity: clicking the pinned row closes the detail, and "follow latest" returns to the newest event (${JSON.stringify({ closed: activityDetailClosed.present, refollowed: activityDetailRefollowed.title })})`,
    ],
    [
      activityReaderBefore.reader === false &&
        activityReaderBefore.detail === false &&
        /activityDetail=1/.test(activityReaderOpen.hash || "") &&
        activityReaderOpen.coversViewport === true &&
        activityReaderOpen.excerpt.startsWith("Cache the compiled pattern") &&
        /2 \/ \d+/.test(activityReaderOpen.nav || "") &&
        activityReaderOpen.overflow === 0 &&
        activityReaderClosed.reader === false &&
        !/activityDetail=/.test(activityReaderClosed.hash || "") &&
        activityReaderClosed.rows > 0,
      `activity: a phone row opens a route-backed reader with previous / next, and Back closes it (${JSON.stringify({ before: activityReaderBefore, open: activityReaderOpen, closed: activityReaderClosed })})`,
    ],
    [
      activityReaderWidened.reader === false &&
        !/activityDetail=/.test(activityReaderWidened.hash || "") &&
        /#15/.test(activityReaderWidened.pane || ""),
      `activity: widening past the reader tier drops the reader and its route flag and keeps the event in the wide pane (${JSON.stringify(activityReaderWidened)})`,
    ],
    [
      activityKeyboard.focused === true &&
        activityKeyboard.tabIndex === 0 &&
        activityKeyboardPinned.following === false &&
        activityKeyboardPinned.selectedTitle !== "" &&
        activityKeyboardPinned.title.endsWith(activityKeyboardPinned.selectedTitle) &&
        activityKeyboardLink.selectedTitle === activityKeyboardPinned.selectedTitle,
      `activity: Enter on a focused row pins it, and Enter on a row's link leaves the selection alone (${JSON.stringify({ keyboard: activityKeyboard, pinned: activityKeyboardPinned.selectedTitle, pane: activityKeyboardPinned.title, afterLink: activityKeyboardLink.selectedTitle })})`,
    ],
    [
      activityPanes.length === 3 &&
        activityPanes.every((p) =>
          p.layout === p.viewport &&
          p.overviewPanes === p.viewport &&
          ["Activity rhythm", "Events per day", "When", "Review verdicts", "Busiest items"].every((t) => p.overviewTitles.includes(t)) &&
          p.tiles >= 9 &&
          ["Who", "Where", "Branches", "What", "How"].every((t) => p.railTitles.includes(t)) &&
          p.whoRows > 1 && p.whoSparks === p.whoRows && p.whoShare === true &&
          p.whereRows > 1 && p.whereSparks === p.whereRows &&
          p.busiestRows > 0 && p.verdictRows > 0 && p.punchCells > 0 &&
          JSON.stringify(p.stackOptions) === JSON.stringify(["kind", "action", "repo", "actor"]) &&
          p.overflow === 0 && p.railSideways <= 1 && p.overviewSideways <= 1 &&
          p.overviewHeight >= 200 && p.detailInside === true,
        ) &&
        activityPanes.find((p) => p.viewport === "wide")?.railColumns === 2 &&
        activityPanes.find((p) => p.viewport === "stack")?.railColumns === 1 &&
        activityPanes.some((p) => p.width === 1800 && p.height === 1169 && p.viewport === "stack"),
      `activity: the pane tiers draw the overview's panes and the who / where / what tables, two-up when wide and stacked on a laptop, with nothing wider than its pane (${JSON.stringify(activityPanes)})`,
    ],
    [activityRankNameFits.length === 2 && activityRankNameFits.every((fit) => fit.rows?.length === 3 && fit.rows.every((row) => !row.missing && row.clipped && row.titleText && row.titleMatchesAccessibleLabel && row.rowHeight === 26 && row.beforeRowHeight === 26 && row.nameInsideRow && row.nameBeforeBar && row.extraStable && row.extraInsideRow && row.rowOverflow) && fit.railOverflow === 0) && activityRankNameFits.some((fit) => fit.width === 1512 && fit.height === 945) && activityRankNameFits.some((fit) => fit.width === 1800 && fit.height === 1169), `activity: long people, repository and branch names clip inside their fixed 26px rows at 1512x945 and 1800x1169 without moving facts or overflowing the rail (${JSON.stringify(activityRankNameFits)})`],
    [
      activityPanesActs.actorPressed === "true" &&
        activityPanesActs.after !== activityPanesActs.before &&
        activityPanesActs.label !== "" &&
        activityPanesActs.detailNamesItem === true &&
        /[?&]repo=/.test(activityPanesActs.hashOn || "") &&
        activityPanesActs.pressed === true &&
        !/[?&]repo=/.test(activityPanesActs.hashOff || "") &&
        /[?&]action=approved(&|$)/.test(activityPanesActs.verdictHash || "") &&
        activityPanesActs.verdictPressed === "true" &&
        !/[?&]action=/.test(activityPanesActs.verdictCleared || "") &&
        /[?&]kind=/.test(activityPanesActs.kindHash || "") &&
        !/[?&]kind=/.test(activityPanesActs.kindCleared || ""),
      `activity: events per day re-split by actor, a busiest item opens its newest event, and Where, review-verdict and What rows toggle their facets (${JSON.stringify(activityPanesActs)})`,
    ],
    [
      ["filterRow", "plainRow", "clippedRow"].every((k) => rankHover[k] && !rankHover[k].missing && rankHover[k].hovered === true && rankHover[k].countMoved < 0.5 && rankHover[k].extraMoved < 0.5 && rankHover[k].tipInRow === true && rankHover[k].tipOverNext === false) &&
        rankHover.filterRow.tipVisible === true &&
        /· click to filter$/.test(rankHover.filterRow.tipText) &&
        rankHover.plainRow.tipVisible === false &&
        rankHover.clippedRow.tipVisible === true &&
        rankHover.clippedRow.tipText.length > 0 &&
        rankHover.clippedRow.label.includes(rankHover.clippedRow.tipText.replace(/ · .*$/, "").slice(0, 20)),
      `activity: in the 2048px stack tier a ranked row's hover moves no cell and its tip stays inside the row: a filter row says what a click does, a fitting name shows no tip, a clipped one shows the whole name (${JSON.stringify(rankHover)})`,
    ],
    [phoneRankName.found && phoneRankName.label === smokeBranchLabel && phoneRankName.clipped === true && phoneRankName.whiteSpace === "nowrap" && phoneRankName.textOverflow === "ellipsis" && phoneRankName.overflow === "hidden" && phoneRankName.armed === "show" && phoneRankName.tipVisibleOnFocus === true && phoneRankName.tipText.includes(smokeBranchLabel) && phoneRankName.tipLabelText === smokeBranchLabel && phoneRankName.tipLabelPreserved === true && phoneRankName.tipWhiteSpace === "normal" && phoneRankName.tipTextOverflow === "clip" && phoneRankName.tipOverflow !== "hidden" && phoneRankName.tipFullyReadable === true && phoneRankName.tipLabelWhiteSpace === "normal" && phoneRankName.tipLabelTextOverflow === "clip" && phoneRankName.tipLabelOverflow !== "hidden" && phoneRankName.tipLabelFullyReadable === true && phoneRankName.nameInsideRow === true && phoneRankName.rowHeight === phoneRankName.rowHeightBefore && phoneRankName.columnsAndRowStable === true, `commits: a long rank name ellipsizes with its full production tooltip label readable at 412x900 without shifting the row or its other cells (${JSON.stringify(phoneRankName)})`],
    [bottomNameTip.found && bottomNameTip.truncated === true && bottomNameTip.text === smokeBranchLabel && bottomNameTip.beforeFix?.bottom > 892 && [bottomNameTip.tipFirstEntry, bottomNameTip.tipSecondEntry].every((tip) => tip?.focused === true && tip?.visible === true && tip.top >= 8 && tip.bottom <= 892), `rank name tip: a truncated branch label that crosses the 412x900 bottom gutter before placement fits after first focus and repeat focus (${JSON.stringify(bottomNameTip)})`],
    [topRepoTip.found && topRepoTip.fits === true && topRepoTip.visibleWhenFits === false && topRepoTip.clipped === true && topRepoTip.focused === true && topRepoTip.link === true && topRepoTip.visibleOnFocus === true && topRepoTip.tipText === topRepoTip.fullName && topRepoTip.readable === true && topRepoTip.insideViewport === true && topRepoTip.clearOfName === true && topRepoTip.rowStable === true, `activity: focusing a truncated "Top repos by events" name shows the full name in a readable tooltip at 412x900 without shifting the row, and a name that fits shows none (${JSON.stringify(topRepoTip)})`],
    [
      rankMore.length >= 5 && rankMore.every((b) => b.more === false && b.rows <= 8),
      `activity: no stack-tier list offers more rows when every row is already shown (${JSON.stringify(rankMore)})`,
    ],
    [has(activityHtml, "card-accent"), "activity: repo/source highlight bar rendered (card-accent)"],
    [activityHeatmap.present === true, "activity: below the pane tiers (1280px) the page draws its plain overview"],
    [!activityHeatmap.present || activityHeatmap.summary === true, "activity: rhythm summary row rendered"],
    [!activityHeatmap.present || JSON.stringify(activityHeatmap.overviewLabels) === JSON.stringify(["events", "busiest day", "active days", "commit", "change request", "review"]), `activity: overview summary keeps rhythm metrics above kind counts (${(activityHeatmap.overviewLabels || []).join(", ")})`],
    [!activityHeatmap.present || activityHeatmap.scope === true, "activity: rhythm section shows its 12-month date range"],
    [!activityHeatmap.present || activityHeatmap.columns === 53, `activity: rhythm heatmap renders one 53-week grid (${activityHeatmap.columns})`],
    [!activityHeatmap.present || activityHeatmap.trend === true, "activity: selected-range trend line rendered"],
    [!activityHeatmap.present || activityHeatmap.trendBucket === "day", `activity: this-week trend uses daily buckets (${activityHeatmap.trendBucket})`],
    [!activityHeatmap.present || activityHeatmap.trendScope === true, "activity: selected-range trend shows its date range"],
    [!activityHeatmap.present || activityHeatmap.rangeSummary === true, "activity: selected-range summary rendered below the trend"],
    [!activityHeatmap.present || JSON.stringify(activityHeatmap.rangeLabels) === JSON.stringify(["events", "busiest day", "active days", "commit", "change request", "review"]), `activity: selected range summary keeps rhythm metrics above kind counts (${(activityHeatmap.rangeLabels || []).join(", ")})`],
    [!activityHeatmap.present || activityHeatmap.rangeRepos >= 1, `activity: selected-range repo summary rendered (${activityHeatmap.rangeRepos || 0} rows)`],
    [!activityHeatmap.present || activityHeatmap.rangeReposSorted === true, "activity: selected-range repo summary sorted by events desc"],
    [!activityHeatmap.present || trendHover.hits > 0, `activity: trend hover hit bands rendered (${trendHover.hits})`],
    [!activityHeatmap.present || trendHover.legend >= 1, `activity: trend legend toggles rendered (${trendHover.legend})`],
    [!activityHeatmap.present || trendHover.lines >= 1, `activity: trend overlay lines rendered (${trendHover.lines})`],
    [!activityHeatmap.present || trendHover.tip === true, "activity: hovering a trend point shows the per-line counts tooltip"],
    [!activityHeatmap.present || trendHover.focus === true, "activity: hovering a trend point enlarges it (focus dot)"],
    [!activityHeatmap.present || activityHeatmap.balancedHeight === true, `activity: feed height balances rhythm panel on wide layout (${activityHeatmap.listHeight}px/${activityHeatmap.panelHeight}px)`],
    [activityBreakpoint["1211"]?.stacked === true && activityBreakpoint["1212"]?.sideBySide === true && activityBreakpoint["1212"]?.gap === "12px", `activity: the rhythm split flips at the 1212px floor (${JSON.stringify(activityBreakpoint)})`],
    // The trend line belongs to the plain overview, below the pane tiers.
    [activityBreakpoint["1280"]?.trendRightGap != null && activityBreakpoint["1280"].trendRightGap <= 24, `activity: trend line reaches the overview panel's right edge (${activityBreakpoint["1280"]?.trendRightGap}px gap)`],
    // 1280 is what the Android wide-layout setting pins the viewport to. It has
    // to land on the side-by-side rule with no stranded width, or a foldable gets
    // desktop chrome with mobile stacking -- the defect this probe exists for.
    [
      // A column whose content stops short of its track leaves a hole the
      // right-edge check cannot see. 363px of one shipped this way.
      Object.values(activityBreakpoint).every((v) => !v?.probeError) &&
        [1212, 1280, 3008].every((w) => (activityBreakpoint[String(w)]?.innerGap ?? 999) <= 13),
      `activity: no column strands width between tracks (${JSON.stringify(Object.fromEntries(Object.entries(activityBreakpoint).map(([w, v]) => [w, v?.innerGap])))})`,
    ],
    [
      activityBreakpoint["1280"]?.sideBySide === true &&
        (activityBreakpoint["1280"]?.deadRight ?? -1) >= 0 &&
        (activityBreakpoint["1280"]?.deadRight ?? -1) <= 1,
      `activity: the forced wide viewport is side by side and uses its full width (${JSON.stringify(activityBreakpoint["1280"])})`,
    ],
    [
      // overflow/scrollLeft keep the check honest: without a scrolled grid there
      // is nothing for the labels to be carried out of view by.
      heatmapWeekdays.present === true && heatmapWeekdays.overflow > 0 && heatmapWeekdays.scrollLeft > 0 &&
        heatmapWeekdays.labels === 3 && heatmapWeekdays.clipped?.length === 0,
      `activity: rhythm weekday labels stay visible while the calendar is scrolled to the latest week (${JSON.stringify(heatmapWeekdays)})`,
    ],
    [!activityHeatmap.present || (activityHeatmap.inRange >= 1 && activityHeatmap.inRange < activityHeatmap.total), `activity: selected range tints a scoped subset of heatmap cells (${activityHeatmap.inRange}/${activityHeatmap.total} in range, present=${activityHeatmap.present})`],
    // page 3b: Items renders issues and change requests in one chronological lookup surface
    [has(itemsHtml, "items-page"), "items: page rendered"],
    [sameRangeButtons(itemsRangeButtons), `items: shared range quick presets rendered without all (${itemsRangeButtons.join(", ")})`],
    [itemsSummary.rows >= 2, `items: rows rendered (${itemsSummary.rows || 0} >= 2)`],
    [itemsSummary.providerLinks >= 1, `items: provider title links rendered (${itemsSummary.providerLinks || 0} >= 1)`],
    [itemsSummary.graphLinks >= 1, `items: related rows keep a focus-in-graph affordance (${itemsSummary.graphLinks || 0} >= 1)`],
    [itemsSummary.detailMetricGraphLinks >= 1, `items: detail related metric remains a focus-in-graph link (${itemsSummary.detailMetricGraphLinks || 0} >= 1)`],
    [/updated \d/.test(itemsSummary.firstUpdated || ""), `items: newest row exposes the updated timestamp first (${itemsSummary.firstUpdated || "empty"})`],
    [!/\bupdated \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}\b/.test(itemsSummary.headText || "") && /\d+ window \/ \d+ total · \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}/.test(itemsSummary.headText || ""), `items: header uses the shared count/window/range summary style (${itemsSummary.headText || "empty"})`],
    [(itemsSummary.sortButtons || []).join(", ") === "Recent, Open" && itemsSummary.activeSortBefore === "Recent", `items: sort control defaults to Recent (${(itemsSummary.sortButtons || []).join(", ") || "none"}; active=${itemsSummary.activeSortBefore || "none"})`],
    [/[?&]itemSort=open/.test(itemsSummary.openSortHash || "") && itemsSummary.activeSortAfter === "Open" && (!itemsSummary.openSortHasOpen || itemsSummary.openSortFirstState === "open"), `items: Open sort is route-backed and puts open rows first (${JSON.stringify({ hash: itemsSummary.openSortHash, active: itemsSummary.activeSortAfter, first: itemsSummary.openSortFirstState, hasOpen: itemsSummary.openSortHasOpen })})`],
    [itemsSummary.hasKindGroup === true && (itemsSummary.kindChips || []).includes("issue") && (itemsSummary.kindChips || []).includes("change request") && !(itemsSummary.kindChips || []).includes("PR/MR") && !(itemsSummary.kindChips || []).includes("all"), `items: reuses the shared kind chips with change request display and no separate all control (${(itemsSummary.kindChips || []).join(", ") || "none"})`],
    [itemsSummary.split === true && itemsSummary.detail === true && itemsSummary.listLeftOfDetail === true, `items: renders a left list with a right detail pane (${JSON.stringify({ split: itemsSummary.split, detail: itemsSummary.detail, listLeftOfDetail: itemsSummary.listLeftOfDetail })})`],
    [itemsSummary.initialDetailTitle.includes(itemsSummary.firstTitle || "__missing__"), `items: defaults the detail pane to the newest row (${JSON.stringify({ row: itemsSummary.firstTitle, detail: itemsSummary.initialDetailTitle })})`],
    [itemsSummary.afterClickDetailTitle.includes(itemsSummary.secondTitle || "__missing__"), `items: selecting a row updates the detail pane (${JSON.stringify({ row: itemsSummary.secondTitle, detail: itemsSummary.afterClickDetailTitle })})`],
    [itemsSummary.selectedRows === 1, `items: exactly one row is marked selected (${itemsSummary.selectedRows || 0})`],
    [(itemsSummary.detailBodyText || "").includes("Provider body"), `items: detail pane renders the synced provider body (${itemsSummary.detailBodyText || "empty"})`],
    [itemsSummary.detailFillsListHeight === true && itemsSummary.detailCardFillsPane === true && itemsSummary.fillsViewport === true && itemsSummary.paneHeightStyleActive === true, `items: detail pane stretches to list height, fills the viewport gutter, uses the measured pane-height style, and its card fills the pane (${JSON.stringify({ list: itemsSummary.listHeight, detail: itemsSummary.detailHeight, card: itemsSummary.detailCardHeight, bottomGap: itemsSummary.bottomGap, splitHeightVar: itemsSummary.splitHeightVar, expectedPaneHeight: itemsSummary.expectedPaneHeight, splitHeightVarRaw: itemsSummary.splitHeightVarRaw })})`],
    [itemsSummary.listWidth > 0 && live.feedWidth > 0 && Math.abs(itemsSummary.listWidth - live.feedWidth) <= 8, `items: left list width matches Live feed width (${JSON.stringify({ itemsList: itemsSummary.listWidth, liveFeed: live.feedWidth, itemsDetail: itemsSummary.detailWidth, liveDetail: live.detailPaneWidth })})`],
    [/\d+ in range|\d+ of \d+/.test(itemsCountText || ""), `items: in-range count rendered (${itemsCountText || "empty"})`],
    [itemsMobileDetail.detailOpen === "true" && itemsMobileDetail.detailDisplay !== "none" && itemsMobileDetail.detailPosition === "fixed" && itemsMobileDetail.backVisible === true && /[?&]itemDetail=1/.test(itemsMobileDetail.hash || "") && itemsMobileDetail.selectedMatchesDetail === true, `items: phone row opens a fixed detail overlay (${JSON.stringify(itemsMobileDetail)})`],
    [itemsMobileDetail.navVisible === true && itemsMobileDetail.navButtons === 2 && itemsMobileDetail.count === `2 / ${itemsSummary.rows}` && itemsMobileDetail.newerDisabled === false && itemsMobileDetail.olderDisabled === false, `items: phone detail shows Live/Reviews-style previous/next navigation (${JSON.stringify(itemsMobileDetail)})`],
    [itemsMobileDetail.leftSwipe?.dispatched === true && itemsMobileDetail.afterLeft?.selectedIndex === 2 && itemsMobileDetail.afterLeft?.motion === "next" && itemsMobileDetail.afterLeft?.count === `3 / ${itemsSummary.rows}` && itemsMobileDetail.afterLeft?.detailTitle.includes(itemsMobileDetail.afterLeft?.rowTitle || "__missing__"), `items: phone detail left-swipe advances to the older item and updates page count (${JSON.stringify(itemsMobileDetail)})`],
    [itemsMobileDetail.rightSwipe?.dispatched === true && itemsMobileDetail.afterRight?.selectedIndex === 1 && itemsMobileDetail.afterRight?.motion === "previous" && itemsMobileDetail.afterRight?.count === `2 / ${itemsSummary.rows}` && itemsMobileDetail.afterRight?.detailTitle.includes(itemsMobileDetail.afterRight?.rowTitle || "__missing__"), `items: phone detail right-swipe returns to the newer item and updates page count (${JSON.stringify(itemsMobileDetail)})`],
    [itemsMobileDetail.beforeLeftScrollTop > 0 && itemsMobileDetail.afterLeft?.cardScrollTop === 0 && itemsMobileDetail.afterLeft?.detailScrollTop === 0 && itemsMobileDetail.beforeRightScrollTop > 0 && itemsMobileDetail.afterRight?.cardScrollTop === 0 && itemsMobileDetail.afterRight?.detailScrollTop === 0, `items: switching detail identities resets both mobile and desktop scroll containers (${JSON.stringify(itemsMobileDetail)})`],
    [itemsMobileDetail.afterBackDetailOpen === "false" && itemsMobileDetail.afterBackDetailDisplay === "none" && itemsMobileDetail.afterBackHash === "#/items", `items: phone history.back returns from detail overlay to the list (${JSON.stringify(itemsMobileDetail)})`],
    // live: the realtime feed seeds from the snapshot and renders precise links
    [has(liveHtml, "live-page"), "live: page rendered"],
    [(() => { try { const o = JSON.parse(sparkTap || "null"); return !!o && o.bars > 0 && o.isDefault === false && /\d\d:\d\d.\d\d:\d\d/.test(o.caption); } catch { return false; } })(), `live: a sparkline bar selects on the first tap (focus+click), showing its bucket window (${sparkTap})`],
    [live.rendered === true && live.rows === 3, `live: snapshot seeds every retained feed row (${live.rows || 0} === 3)`],
    [JSON.stringify(live.rowTargetTitles || []) === JSON.stringify(["Widget overflow", "Add live feed", "Old widget note"]), `live: issue and change-request rows show their target title before body content (${JSON.stringify(live.rowTargetTitles || [])})`],
    [live.detailTargetTitle === "Widget overflow" && /\/issues\/42$/.test(live.detailTargetLink || ""), `live: detail shows and links the selected work-item title (${JSON.stringify({ title: live.detailTargetTitle, link: live.detailTargetLink })})`],
    [live.detailTargetTitleFontSize === "18px", `live: detail work-item title is one visual step above body copy (${live.detailTargetTitleFontSize || "missing"})`],
    [(live.firstRowTop || 0) >= (live.feedTop || 0) - 1 && (live.firstRowBottom || 0) <= (live.feedBottom || 0) + 1, `live: first virtualized feed row is visible inside the feed viewport (${JSON.stringify({ firstRowTop: live.firstRowTop, firstRowBottom: live.firstRowBottom, feedTop: live.feedTop, feedBottom: live.feedBottom })})`],
    [(live.documentScrollHeight || 0) <= (live.documentClientHeight || 0) + 2, `live: desktop Live page does not grow taller than the viewport (${JSON.stringify({ scrollHeight: live.documentScrollHeight, clientHeight: live.documentClientHeight })})`],
    [liveFoldable.splitColumns === 2 && liveFoldable.disclosureDisplay !== "none" && liveFoldable.pulseOpen === "false" && liveFoldable.pulseDisplay === "none", `live: a short-but-wide viewport keeps the two-pane split and folds the metric strip by default (${JSON.stringify(liveFoldable)})`],
    [liveFoldable.disclosureBelowHeaderMain === true && Math.abs(liveFoldable.disclosureLeftGap || 0) <= 2 && Math.abs(liveFoldable.disclosureRightGap || 0) <= 2, `live: compact viewports wrap the metrics control onto a full-width header row (${JSON.stringify(liveFoldable)})`],
    [(liveFoldable.feedHeight || 0) >= 240 && (liveFoldable.feedHeight || 0) <= (liveFoldable.clientHeight || 0) && liveFoldable.firstRowFits === true, `live: the foldable feed keeps a usable pane with its first row inside it (${JSON.stringify(liveFoldable)})`],
    [
      ["flex", "inline-flex"].includes(liveForcedWideAtRest.disclosureDisplay) && liveForcedWideAtRest.pulseOpen === "true",
      `live: the forced wide viewport offers the metrics control and still defaults the strip open (${JSON.stringify(liveForcedWideAtRest)})`,
    ],
    [
      liveForcedWideAtRest.disclosureInHeader === true &&
        Math.abs(liveForcedWideAtRest.disclosureRightGap || 0) <= 2 &&
        (liveForcedWideAtRest.disclosureHeaderCenterDelta || 0) <= 2,
      `live: roomy viewports place the metrics control at the trailing edge of the Live header (${JSON.stringify(liveForcedWideAtRest)})`,
    ],
    [
      liveForcedWideCollapsed.pulseOpen === "false" &&
        liveForcedWideCollapsed.pulseDisplay === "none" &&
        liveForcedWideCollapsed.feedHeight > liveForcedWideAtRest.feedHeight,
      `live: pressing it on the forced wide viewport actually removes the strip and gives the height to the feed (${JSON.stringify({ atRest: liveForcedWideAtRest, collapsed: liveForcedWideCollapsed })})`,
    ],
    [liveFoldableExpanded.pulseOpen === "true" && liveFoldableExpanded.pulseVisible === true && (liveFoldableExpanded.feedHeight || 0) >= 240 && (liveFoldableExpanded.feedHeight || 0) <= (liveFoldableExpanded.clientHeight || 0) && liveFoldableExpanded.canScroll === true, `live: re-expanding the metrics on a foldable keeps the feed usable and lets the page scroll to it (${JSON.stringify(liveFoldableExpanded)})`],
    [liveFoldable.canScroll === true && liveFoldableCollapsedScrolled.scrollY > 0 && liveFoldableCollapsedScrolled.feedHeight > liveFoldable.feedHeight && liveFoldableCollapsedScrolled.feedScrollHeight > liveFoldableCollapsedScrolled.feedHeight && liveFoldableCollapsedScrolled.splitTop >= liveFoldableCollapsedScrolled.tabsBottom + 8 && liveFoldableCollapsedScrolled.splitTop <= liveFoldableCollapsedScrolled.tabsBottom + 16, `live: a folded short-wide page scrolls its chrome away and grows a still-bounded feed below the sticky tabs (${JSON.stringify({ atRest: liveFoldable, scrolled: liveFoldableCollapsedScrolled })})`],
    [liveFoldableScrolled.scrollY > 0 && liveFoldableScrolled.feedHeight > liveFoldableExpanded.feedHeight, `live: an expanded short-wide page also grows the feed as its chrome scrolls away (${JSON.stringify({ atRest: liveFoldableExpanded.feedHeight, scrolled: liveFoldableScrolled })})`],
    [shortDesktopStats.disclosureOnScreen === true && shortDesktopStats.bodyOnScreen === false && shortDesktopStatsExpanded.bodyOnScreen === true, `board: a short desktop folds the stats strip behind a working disclosure (${JSON.stringify({ collapsed: shortDesktopStats, expanded: shortDesktopStatsExpanded })})`],
    [roomyDesktopStats.disclosureOnScreen === false && roomyDesktopStats.bodyOnScreen === true, `board: a roomy desktop still shows the stats strip inline with no disclosure (${JSON.stringify(roomyDesktopStats)})`],
    [live.avatarHref === "https://github.com/octocat" && /avatars\.githubusercontent\.com\/u\/583231/.test(live.avatarImgSrc || "") && /Octocat/.test(live.avatarLabel || ""), `live: newest row renders a linked profile avatar (${JSON.stringify({ href: live.avatarHref, src: live.avatarImgSrc, label: live.avatarLabel })})`],
    [(live.rowText || []).some((text) => text.includes("Old widget note")), `live: row outside the 5h pulse remains retained in the 1000-event buffer (${JSON.stringify(live.rowText || [])})`],
    [live.avatarDotContent === "none", `live: feed avatars render without a lower-right category dot (${live.avatarDotContent || "empty"})`],
    [(live.unselectedAccent?.width || 0) >= 3 && (live.unselectedAccent?.opacity || 0) > 0.4 && live.unselectedAccent?.matchesCategory === true && !/rgba\\(0, 0, 0, 0\\)/.test(live.unselectedAccent?.background || ""), `live: non-selected rows show the category-colored left accent line (${JSON.stringify(live.unselectedAccent || {})})`],
    [live.selectedAccent?.matchesCategory === true && live.selectedAccent?.category !== live.unselectedAccent?.category && live.selectedAccent?.background !== live.unselectedAccent?.background, `live: distinct event categories render distinct left accent colours (${JSON.stringify({ selected: live.selectedAccent, unselected: live.unselectedAccent })})`],
    [(live.selectedAccent?.opacity || 0) >= (live.unselectedAccent?.opacity || 0) && live.selectedAccent?.rowBackground !== live.unselectedAccent?.rowBackground, `live: selected row preserves category cues with subtle background emphasis (${JSON.stringify({ selected: live.selectedAccent, unselected: live.unselectedAccent })})`],
    [live.detailAvatarHref === "https://github.com/octocat" && /avatars\.githubusercontent\.com\/u\/583231/.test(live.detailAvatarImgSrc || "") && /Octocat/.test(live.detailAvatarLabel || "") && live.detailAvatarDotContent === "none", `live: detail pane renders the selected actor avatar without a dot (${JSON.stringify({ href: live.detailAvatarHref, src: live.detailAvatarImgSrc, label: live.detailAvatarLabel, dot: live.detailAvatarDotContent })})`],
    [/^2\/5h$/.test(live.activityText || ""), `live: Activity headline counts the full sparkline window, including the outside-hour event (${live.activityText || "empty"})`],
    [/^3\/1000$/.test(live.bufferText || ""), `live: Buffer headline shows retained rows over the memory cap (${live.bufferText || "empty"})`],
    [(live.bufferRanks || [])[0] === "The Octocat · 2 events" && (live.bufferRanks || [])[1] === "hubot · 1 event", `live: Buffer ranks people by retained activity (${JSON.stringify(live.bufferRanks || [])})`],
    [(live.repoRanks || [])[0] === "acme/widgets · 3 events", `live: Active now ranks repos by retained activity (${JSON.stringify(live.repoRanks || [])})`],
    [liveRankHover.visible === true && liveRankHover.text === "2" && liveRankHover.cursor === "pointer" && liveRankHover.tag === "A" && liveRankHover.href === "https://github.com/octocat", `live: hovering a Buffer rank avatar reveals its exact count, and the avatar links to the profile (${JSON.stringify(liveRankHover)})`],
    // The name tip must PAINT under a real hover, not merely exist in the DOM.
    // Review raised that .live-rank-footer would clip it; the clipping is on
    // .live-rank-name, a sibling child, and this pins that — `clipper` walks the
    // ancestors, so an overflow added anywhere above the tip fails here.
    [
      liveRankHover.nameVisible === true &&
        liveRankHover.nameText === "The Octocat" &&
        liveRankHover.nameWidth > 0 &&
        liveRankHover.nameHeight > 0 &&
        liveRankHover.nameBelowFooter === true &&
        liveRankHover.clipper === null,
      `live: the rank name tip paints below its footer with no clipping ancestor (${JSON.stringify(liveRankHover)})`,
    ],
    [Math.abs((live.detailPaneHeight || 0) - (live.feedHeight || 0)) <= 2 && (live.detailPaneHeight || 0) > 0, `live: detail pane height matches the feed height (${live.detailPaneHeight || 0}px vs ${live.feedHeight || 0}px)`],
    [live.detailCardFillsPane === true, `live: short detail card fills the pane (${JSON.stringify({ pane: live.detailPaneHeight, card: live.detailCardHeight })})`],
    // The cold-start seed requests the SMALL seed limit (LIVE_SEED_LIMIT=200), not
    // the buffer cap, so the first paint isn't a ~26MB download; the poll-since
    // request still uses the buffer cap (it returns only rows after the cursor).
    [hasLiveSnapshotUrl((url) => url.pathname === "/api/live-snapshot" && url.searchParams.get("limit") === String(LIVE_SEED_LIMIT) && !url.searchParams.has("since")), `live: cold-start seed requests the small seed limit (${liveSnapshotUrlsAfterPoll.join(", ") || "none"})`],
    [hasLiveSnapshotUrl((url) => url.pathname === "/api/live-snapshot" && url.searchParams.get("limit") === String(LIVE_EVENT_BUFFER_LIMIT) && url.searchParams.get("since") === "3"), `live: polling fallback requests only rows after the cursor (${liveSnapshotUrlsAfterPoll.join(", ") || "none"})`],
    [live.statusUnavailable === false, `live: a seeded feed never reads Unavailable (${live.statusText || "empty"})`],
    [live.statusText === "Streaming" && live.statusHasTransport === false, `live: polling status pill renders only Streaming (${live.statusText || "empty"})`],
    [liveHiddenType.toggled === true && liveHiddenType.rows === 1 && liveHiddenType.allCount === "1" && liveHiddenType.hasCommentChip === false && liveHiddenType.hasCommentRow === false && /^2\/5h$/.test(liveHiddenType.activityText || "") && /^3\/1000$/.test(liveHiddenType.bufferText || ""), `live: Settings event-type checkbox hides the comment feed/chip while pulse remains raw (${JSON.stringify(liveHiddenType)})`],
    [(liveHiddenType.bufferRanks || [])[0] === "The Octocat · 2 events" && (liveHiddenType.bufferRanks || [])[1] === "hubot · 1 event" && (liveHiddenType.repoRanks || [])[0] === "acme/widgets · 3 events", `live: hidden event types keep rank charts scoped to the raw retained buffer (${JSON.stringify({ bufferRanks: liveHiddenType.bufferRanks, repoRanks: liveHiddenType.repoRanks })})`],
    [liveRankFit.allFit === true && / /.test(liveRankFit.columns || ""), `live: six-rank charts fit without horizontal overflow at 1024px (${JSON.stringify(liveRankFit)})`],
    [activityMidWidthFilters.length === 4 && activityMidWidthFilters.every(r => r.groups > 0 && r.maxToggles >= 12 && r.groupsFit && r.noHorizontalOverflow), `activity: filter groups wrap without horizontal overflow at 761-1211px (${JSON.stringify(activityMidWidthFilters)})`],
    // event-link precision: the auto-selected newest event (a comment) shows the
    // exact ev.url permalink (#issuecomment-…) in its detail pane …
    [live.detailLink.includes("#issuecomment-"), `live: the newest event's detail links to the exact event permalink (${live.detailLink || "none"})`],
    // … and selecting a row without an event url falls back to the target url.
    [/\/pull\/\d+$/.test(liveFallbackLink), `live: a selected row without an event url falls back to the target url (${liveFallbackLink || "none"})`],
    [liveMobileCards.bufferChartHidden === true && liveMobileCards.activeChartHidden === true && liveMobileCards.bufferMobileSubVisible === true && liveMobileCards.activeMobileSubVisible === true && liveMobileCards.bufferMobileSub === "retained events · memory cap", `live: phone hides rank charts and shows compact summaries (${JSON.stringify(liveMobileCards)})`],
    [liveFilterLabelToggles.toggled === true && liveFilterLabelToggles.restored === true && liveFilterLabelToggles.nestedLink === false, `live: filter name toggles selection independently of outbound action (${JSON.stringify(liveFilterLabelToggles)})`],
    [liveMobileFilterMenu.buttonEnabled === true && liveMobileFilterMenu.menuPresent === true && liveMobileFilterMenu.left >= 0 && liveMobileFilterMenu.right <= liveMobileFilterMenu.viewportWidth, `live: phone repo filter menu stays inside the viewport (${JSON.stringify(liveMobileFilterMenu)})`],
    [liveMobileOpen.detailOpen === "true" && liveMobileOpen.detailDisplay !== "none" && liveMobileOpen.detailPosition === "fixed" && liveMobileOpen.backVisible === true && /[?&]liveDetail=1/.test(liveMobileOpen.hash || ""), `live: phone row opens a fixed detail overlay (${JSON.stringify(liveMobileOpen)})`],
    [liveMobileNav.navButtons === 2 && liveMobileNav.motion === "next" && liveMobileNav.selectedIndex === "1" && /2\s*\/\s*\d+/.test(liveMobileNav.count || "") && liveMobileNav.selectedMatchesDetail === true && liveMobileNav.newerDisabled === false && liveMobileNav.olderDisabled === false, `live: phone detail Older button advances detail and selected feed row together (${JSON.stringify(liveMobileNav)})`],
    [liveMobileBeforeNavScroll > 0 && liveMobileNav.cardScrollTop === 0 && liveMobileNav.detailScrollTop === 0, `live: switching detail identities resets both mobile and desktop scroll containers (${JSON.stringify({ before: liveMobileBeforeNavScroll, after: liveMobileNav })})`],
    [liveMobileNav.navInsideCard === false && liveMobileNav.navTop >= liveMobileNav.cardBottom, `live: phone detail navigation sits below the detail card (${JSON.stringify(liveMobileNav)})`],
    [liveMobileNav.cardScrollable === true && liveMobileNav.navBottom <= liveMobileNav.viewportHeight && liveMobileNav.navViewportBottomGap >= 8 && liveMobileNav.navViewportBottomGap <= 48 && liveMobileNav.detailScrollHeight <= liveMobileNav.detailClientHeight + 4, `live: phone long detail body scrolls inside a fixed-height card while navigation stays pinned (${JSON.stringify(liveMobileNav)})`],
    [liveMobileReducedMotion.matches === true && liveMobileReducedMotion.motion === "next" && liveMobileReducedMotion.animationName === "none", `live: phone detail directional motion respects reduced-motion (${JSON.stringify(liveMobileReducedMotion)})`],
    [liveMobileSwipe.dispatch?.dispatched === true && liveMobileSwipe.motion === "previous" && liveMobileSwipe.selectedIndex === "0" && /1\s*\/\s*\d+/.test(liveMobileSwipe.count || "") && liveMobileSwipe.selectedMatchesDetail === true && liveMobileSwipe.newerDisabled === true && liveMobileSwipe.olderDisabled === false, `live: phone detail right-swipe returns to the newer event and selected feed row (${JSON.stringify(liveMobileSwipe)})`],
    [liveMobileLeftSwipe.dispatch?.dispatched === true && liveMobileLeftSwipe.motion === "next" && liveMobileLeftSwipe.selectedIndex === "1" && /2\s*\/\s*\d+/.test(liveMobileLeftSwipe.count || "") && liveMobileLeftSwipe.selectedMatchesDetail === true && liveMobileLeftSwipe.newerDisabled === false && liveMobileLeftSwipe.olderDisabled === false, `live: phone detail left-swipe advances to the older event and selected feed row (${JSON.stringify(liveMobileLeftSwipe)})`],
    [liveMobileTableMidSwipe.dispatch?.dispatched === true && liveMobileTableMidSwipe.dispatch.scrollLeft > 0 && liveMobileTableMidSwipe.dispatch.scrollLeft < liveMobileTableMidSwipe.dispatch.maxScrollLeft && liveMobileTableMidSwipe.motion === "next" && liveMobileTableMidSwipe.selectedIndex === "1" && /2\s*\/\s*\d+/.test(liveMobileTableMidSwipe.count || "") && liveMobileTableMidSwipe.selectedMatchesDetail === true, `live: phone detail lets a horizontally scrollable markdown table consume swipes before its edge (${JSON.stringify(liveMobileTableMidSwipe)})`],
    [liveMobileTableEdgeSwipe.dispatch?.dispatched === true && liveMobileTableEdgeSwipe.dispatch.maxScrollLeft > 0 && liveMobileTableEdgeSwipe.dispatch.scrollLeft === liveMobileTableEdgeSwipe.dispatch.maxScrollLeft && liveMobileTableEdgeSwipe.motion === "next" && liveMobileTableEdgeSwipe.selectedIndex === "2" && /3\s*\/\s*\d+/.test(liveMobileTableEdgeSwipe.count || "") && liveMobileTableEdgeSwipe.selectedMatchesDetail === true, `live: phone detail changes page from a markdown table once the horizontal edge is reached (${JSON.stringify(liveMobileTableEdgeSwipe)})`],
    [liveMarkdownSanitize.hasTable === true && liveMarkdownSanitize.keepsSafeRawTag === true && liveMarkdownSanitize.stripsScript === true && liveMarkdownSanitize.stripsImg === true && liveMarkdownSanitize.stripsEventHandler === true && liveMarkdownSanitize.linkRendered === true && liveMarkdownSanitize.stripsJsHref === true && liveMarkdownSanitize.xssNotExecuted === true, `live: react-markdown renders GFM tables + raw HTML through the hardened sanitize schema — keeps <kbd>/<sub>, strips <script>/<img>/event-handlers, neutralizes javascript: hrefs, no XSS executed (${JSON.stringify(liveMarkdownSanitize)})`],
    [liveMobileAfterTableReturn.dispatch?.dispatched === true && liveMobileAfterTableReturn.motion === "previous" && liveMobileAfterTableReturn.selectedIndex === "1" && /2\s*\/\s*\d+/.test(liveMobileAfterTableReturn.count || "") && liveMobileAfterTableReturn.selectedMatchesDetail === true, `live: phone detail returns from the table-edge page for subsequent gesture checks (${JSON.stringify(liveMobileAfterTableReturn)})`],
    [liveMobileIgnoredLinkSwipe.dispatch?.dispatched === true && liveMobileIgnoredLinkSwipe.motion === liveMobileAfterTableReturn.motion && liveMobileIgnoredLinkSwipe.selectedIndex === "1" && /2\s*\/\s*\d+/.test(liveMobileIgnoredLinkSwipe.count || "") && liveMobileIgnoredLinkSwipe.selectedMatchesDetail === true && liveMobileIgnoredLinkSwipe.newerDisabled === false && liveMobileIgnoredLinkSwipe.olderDisabled === false, `live: phone detail ignores swipes that start on the title link (${JSON.stringify(liveMobileIgnoredLinkSwipe)})`],
    [liveMobileOverlaySwipe.dispatch?.dispatched === true && liveMobileOverlaySwipe.motion === "previous" && liveMobileOverlaySwipe.selectedIndex === "0" && /1\s*\/\s*\d+/.test(liveMobileOverlaySwipe.count || "") && liveMobileOverlaySwipe.selectedMatchesDetail === true && liveMobileOverlaySwipe.newerDisabled === true && liveMobileOverlaySwipe.olderDisabled === false, `live: phone detail accepts swipe gestures from the full overlay surface (${JSON.stringify(liveMobileOverlaySwipe)})`],
    [liveMobileAway.hash === "#/activity" && liveMobileAway.activityVisible === true, `live: phone can leave Live while detail is open (${JSON.stringify(liveMobileAway)})`],
    [liveMobileReturnDetail.detailOpen === "true" && liveMobileReturnDetail.detailDisplay !== "none" && liveMobileReturnDetail.feedRows >= 2 && /[?&]liveDetail=1/.test(liveMobileReturnDetail.hash || ""), `live: phone history.back from another tab returns to the route-backed detail overlay (${JSON.stringify(liveMobileReturnDetail)})`],
    [liveMobileBack.detailOpen === "false" && liveMobileBack.detailDisplay === "none" && liveMobileBack.feedRows >= 2 && liveMobileBack.hash === "#/live", `live: phone history.back returns from detail overlay to the feed (${JSON.stringify(liveMobileBack)})`],
    [liveBreakpointClear.detailOpen === "false" && liveBreakpointClear.hash === "#/live", `live: widening past the phone overlay breakpoint clears the detail route (${JSON.stringify(liveBreakpointClear)})`],
    [liveBreakpointBackToLive.hash === "#/live" && liveBreakpointBackToLive.liveVisible === true, `live: after breakpoint cleanup, one Back from another tab returns to Live (${JSON.stringify(liveBreakpointBackToLive)})`],
    [liveBreakpointBackToSentinel.hash === "#/commits" && liveBreakpointBackToSentinel.commitsVisible === true, `live: breakpoint cleanup does not leave a duplicate Live history entry (${JSON.stringify(liveBreakpointBackToSentinel)})`],
    [/^1000\/1000$/.test(liveLargeBuffer.bufferText || "") && liveLargeBuffer.rows > 0 && liveLargeBuffer.rows < 80 && liveLargeBuffer.firstIndex === 0 && liveLargeBuffer.lastIndex < 80, `live: 1000 retained events render a bounded virtual row window (${JSON.stringify(liveLargeBuffer)})`],
    // page 3b: commits log — commit-only projection with SCM filters
    [has(commitsHtml, "commits-page"), "commits: page rendered"],
    [sameRangeButtons(commitsRangeButtons), `commits: shared range quick presets rendered without all (${commitsRangeButtons.join(", ")})`],
    [commitsRowsAll >= 4, `commits: commit rows rendered (${commitsRowsAll} >= 4)`],
    [commitsRowsAll < 80, `commits: virtualized rows stay bounded (${commitsRowsAll} < 80)`],
    [!has(commitsHtml, 'class="controls"'), "commits: shared facet Controls are not rendered (SCM filters are page-local)"],
    [commitsNoDatalist === true, "commits: native <datalist> is gone (replaced by the self-styled combobox)"],
    [commitsCombo.styledList === true, "commits: opening the filter renders the self-styled suggestion list"],
    [commitsCombo.options >= 2, `commits: combobox offers each repo with commits (${commitsCombo.options || 0} >= 2)`],
    [commitsToolbarLayout.repoBeforeBranch === true, "commits: repo filter renders before the branch selector"],
    [
      // One filter group, kept together. It used to sit at the two ends of the
      // toolbar, so choosing a repo and then a branch crossed the whole page.
      commitsToolbarLayout.stacked === true ||
        (commitsToolbarLayout.branchGap !== undefined &&
          commitsToolbarLayout.branchGap >= 0 &&
          commitsToolbarLayout.branchGap <= 24),
      `commits: the branch picker sits beside the repo filter, not at the far edge (${JSON.stringify({ gap: commitsToolbarLayout.branchGap, trailing: commitsToolbarLayout.branchTrailing })})`,
    ],
    [commitsToolbarLayout.chromeHeightsMatch === true, `commits: repo combobox and branch picker share the same pill height (${commitsToolbarLayout.repoFieldHeight ?? "n/a"}px vs ${commitsToolbarLayout.branchHeight ?? "n/a"}px)`],
    [commitsToolbarLayout.topAligned === true, `commits: repo and branch filters ${commitsToolbarLayout.stacked ? "stack compactly" : "align at the top"} (${commitsToolbarLayout.topDelta ?? "n/a"}px)`],
    [commitsHasCommitLink === true, "commits: commit row title links to the provider commit page"],
    [commitsHasCopyHash === true, "commits: commit hash copy buttons rendered"],
    [commitsBranchControl.rendered === true && commitsBranchControl.enabled === true && commitsBranchControl.options >= 3, `commits: branch selector renders all plus synthetic branches (${commitsBranchControl.options || 0} options)`],
    [commitsAuthorControl.rendered === true && commitsAuthorControl.enabled === true && commitsAuthorControl.options >= 2, `commits: author selector renders all plus each author (${commitsAuthorControl.options || 0} options)`],
    [commitsDiffStat.withStat >= 1, `commits: line counts render where the producer supplied them (${commitsDiffStat.withStat || 0} rows, e.g. "${commitsDiffStat.text || "n/a"}")`],
    [commitsDiffStat.withoutStat >= 1, `commits: a commit without counts shows none rather than +0 -0 (${commitsDiffStat.withoutStat || 0} rows)`],
    [commitsDiffStat.inlineWithSha === true, "commits: line counts sit on the sha line, not on a new row"],
    [
      // Authors first: the question the page is opened with. Branches last:
      // the longest list, and the toolbar already answers it.
      JSON.stringify(commitsRailOrder) === JSON.stringify(["Top authors", "Top repos", "Commit types", "Top branches"]),
      `commits: digest rail is ordered authors, repos, types, branches (${commitsRailOrder.join(" / ") || "none"})`,
    ],
    [commitsBodyButtons >= 1, `commits: body toggle renders for commits with details.body (${commitsBodyButtons} >= 1)`],
    [commitsToolbarLayout.bodyToggleHasNoTitle === true, "commits: body toggle has no hover title"],
    [commitsBodyTogglePlacement.rendered === true && commitsBodyTogglePlacement.sameLine === true && commitsBodyTogglePlacement.hugsTitle === true, `commits: body toggle sits at the title tail (${commitsBodyTogglePlacement.lineWidth || 0}px of ${commitsBodyTogglePlacement.mainWidth || 0}px)`],
    [commitsBodyExpanded === true, "commits: clicking body toggle expands the commit body inline"],
    [commitsExpandedBodyLayout.scrollsInternally === false, `commits: expanded commit body renders without an inner scroller (${commitsExpandedBodyLayout.overflowY || "unknown"})`],
    [commitsExpandedBodyLayout.mainTrailingGap >= 0 && commitsExpandedBodyLayout.mainTrailingGap <= 2, `commits: expanded body panel is the last main-column item (${commitsExpandedBodyLayout.mainTrailingGap}px)`],
    [commitsExpandedBodyLayout.bodyContentTrailingGap >= 8 && commitsExpandedBodyLayout.bodyContentTrailingGap <= 18, `commits: expanded card shrinks to rendered content (${commitsExpandedBodyLayout.bodyContentTrailingGap}px)`],
    [commitsExpandedBodyLayout.afterGap >= 6 && commitsExpandedBodyLayout.afterGap <= 14, `commits: expanded row keeps compact spacing before the next row (${commitsExpandedBodyLayout.afterGap}px)`],
    [commitsExpandedBodyLayout.rowTrailingGap >= 6 && commitsExpandedBodyLayout.rowTrailingGap <= 14, `commits: expanded virtual row reserves only the row gap (${commitsExpandedBodyLayout.rowTrailingGap}px)`],
    [commitsDateSlotsHaveLabels === true, "commits: date separator slots only render with date labels"],
    [commitsDateSlotsAreGrouped === true, "commits: rows without a date heading do not render standalone separators"],
    [commitsRowBodyGap.count >= 1 && commitsRowBodyGap.minGap >= 6, `commits: row cards keep visible spacing without separator glyphs (${commitsRowBodyGap.minGap}px >= 6px)`],
    [has(commitsHtml, "abc1234"), "commits: short hash rendered"],
    [
      commitsFirstRowDated === false,
      "commits: the opening row carries no date separator, so it is not taller than the rest",
    ],
    [
      commitsRailAlignment.found === true && commitsRailAlignment.offset === 0,
      `commits: the list and its overview column start on the same line (${JSON.stringify(commitsRailAlignment)})`,
    ],
    [/\d+ in range/.test(commitsCountText), `commits: in-range count rendered (${commitsCountText})`],
    [!!commitsFiltered.hash && commitsFiltered.hash.includes("repo=example-group"), `commits: picking an option writes ?repo= to the URL (${commitsFiltered.hash || "empty"})`],
    [commitsFiltered.inputValue.includes("example-group/symphony-board-fixture"), `commits: picked repo fills the combobox input (${commitsFiltered.inputValue || "empty"})`],
    [commitsFiltered.rows >= 1 && commitsFiltered.onlyPicked === true, `commits: feed narrows to the picked repo (${commitsFiltered.rows || 0} rows, onlyPicked=${commitsFiltered.onlyPicked})`],
    // page 4: repo analytics uses the contract's repo_metrics rows
    [has(repoHtml, "repo-analytics-page"), "repo analytics: page rendered"],
    [sameRangeButtons(repoRangeButtons), `repo analytics: shared range quick presets rendered without all (${repoRangeButtons.join(", ")})`],
    [repoRows >= 2, `repo analytics: repo rows rendered (${repoRows} >= 2)`],
    [/repos/.test(repoCountText), `repo analytics: repo count rendered (${repoCountText})`],
    [has(repoHtml, "Activity") && has(repoHtml, "Commits") && has(repoHtml, "Comments"), "repo analytics: activity, commits, and comments columns rendered"],
    [has(repoHtml, "change requests opened") && has(repoHtml, "merged change requests") && has(repoHtml, "Change requests") && has(repoHtml, 'data-label="Change requests"') && !has(repoHtml, "PR/MR"), "repo analytics: summary, table, and mobile labels use neutral change request wording"],
    [has(repoHtml, "repo-trend-bar"), "repo analytics: trend bars rendered"],
    [repoLinks.providerLinks.some((href) => href.startsWith("https://")), "repo analytics: repo names link to provider repo pages"],
    [repoLinks.metricLinks.some((href) => href.startsWith("#/activity") && href.includes("source=") && href.includes("repo=")), "repo analytics: activity metric links are source-aware"],
    [repoLinks.metricLinks.some((href) => href.startsWith("#/commits") && href.includes("source=") && href.includes("repo=")), "repo analytics: commit metric links are source-aware"],
    [repoLinks.metricLinks.some((href) => href.startsWith("#/activity") && href.includes("action=commented") && href.includes("source=") && href.includes("repo=")), "repo analytics: Comments metric links to commented Activity drilldown"],
    [repoLinks.metricLinks.some((href) => href.startsWith("#/activity") && href.includes("kind=review") && href.includes("source=") && href.includes("repo=")), "repo analytics: Reviews activity metric keeps a review Activity drilldown"],
    [repoLinks.metricLinks.some((href) => href.startsWith("#/reviews") && href.includes("ireview=unresolved") && href.includes("isource=") && href.includes("irepo=")), "repo analytics: Threads metric links to the Reviews unresolved-thread inbox"],
    [has(repoHtml, "activity") || has(repoHtml, "limited"), "repo analytics: data-quality badge rendered"],
    [repoQualityBadgeLayout.count >= 1 && repoQualityBadgeLayout.sameWidth === true && repoQualityBadgeLayout.maxWidth <= 56, `repo analytics: quality badges use one compact active-sized width (${repoQualityBadgeLayout.maxWidth || 0}px, ${repoQualityBadgeLayout.texts?.join(", ") || "none"})`],
    [repoTableLayout.tableWidth >= 3200 && Math.abs((repoTableLayout.tableWidth || 0) - (repoTableLayout.wrapWidth || 0)) <= 24 && repoTableLayout.repoWidth >= 300 && repoTableLayout.repoWidth <= 400 && repoTableLayout.trendWidth >= 210 && repoTableLayout.actorsWidth >= 1500 && repoTableLayout.numericMin >= 104 && repoTableLayout.numericMax <= 112 && repoTableLayout.repoShare <= 0.12 && repoTableLayout.actorsShare >= 0.45, `repo analytics: ultra-wide layout caps repo width and gives surplus width to actors (table=${repoTableLayout.tableWidth || 0}px wrap=${repoTableLayout.wrapWidth || 0}px repo=${repoTableLayout.repoWidth || 0}px trend=${repoTableLayout.trendWidth || 0}px actors=${repoTableLayout.actorsWidth || 0}px numeric=${repoTableLayout.numericMin || 0}-${repoTableLayout.numericMax || 0}px shares=${repoTableLayout.repoShare || 0}/${repoTableLayout.actorsShare || 0})`],
    [has(repoHtml, "card-accent") || has(repoHtml, "repo-row-accent"), "repo analytics: repo/source highlight accent rendered"],
    // the repo-name meta renders the new `last_activity_at` as "· active <relative>"
    // (2.5.0) rather than the old earliest-observed "since" timestamp.
    [/active \d/.test(repoHtml), "repo analytics: repo row renders the 'last active' timestamp label"],
    // page 5: Reviews is a master-detail thread inbox (list + detail), like Live.
    [has(reviewsHtml, "reviews-page"), "reviews: page rendered"],
    [sameRangeButtons(reviewsRangeButtons), `reviews: shared range quick presets rendered without all (${reviewsRangeButtons.join(", ")})`],
    [reviewsSummary.rows >= 1 && /open threads/.test(reviewsCountText), `reviews: unresolved thread rows rendered (${reviewsSummary.rows || 0}, ${reviewsCountText || "empty"})`],
    [reviewsSummary.groupedSortTitle === "Unresolved first, newest groups first, then grouped by repo and the change request each thread hangs off" && !/PR\/MR|PRs/.test(reviewsSummary.groupedSortTitle || ""), `reviews: grouped sort tooltip uses neutral change request wording (${reviewsSummary.groupedSortTitle || "empty"})`],
    [reviewsSummary.detailLink.includes("/pull/15#discussion_"), `reviews: detail title links to provider discussion (${reviewsSummary.detailLink || "none"})`],
    [reviewsSummary.statuses.includes("unresolved"), `reviews: unresolved status badge rendered (${reviewsSummary.statuses.join(", ") || "none"})`],
    [reviewsSummary.previews.some((text) => text.includes("Cache the compiled pattern")), "reviews: comment preview text rendered inline"],
    [reviewsSummary.detailComments >= 1, `reviews: detail pane renders the selected thread's comment chain (${reviewsSummary.detailComments || 0})`],
    [reviewsSummary.detailMatchesFeed === true && reviewsSummary.detailCardFillsPane === true, `reviews: detail pane matches feed height and its card fills the pane (${JSON.stringify({ feed: reviewsSummary.feedHeight, detail: reviewsSummary.detailHeight, card: reviewsSummary.detailCardHeight })})`],
    [reviewsSummary.rowAvatars === 0, `reviews: list rows carry no avatar — avatars live only in the thread (${reviewsSummary.rowAvatars})`],
    [/avatars\.githubusercontent\.com/.test(reviewsSummary.commentAvatarSrc), `reviews: thread comment renders the author photo from avatar_url (${reviewsSummary.commentAvatarSrc || "none"})`],
    [reviewsSummary.commentAvatarLayout?.avatarIsCardChild === true && reviewsSummary.commentAvatarLayout?.mainStartsAfterAvatar === true, `reviews: thread comment avatar leads the comment body like Live detail rows (${JSON.stringify(reviewsSummary.commentAvatarLayout || {})})`],
    [reviewsSummary.navInsideCard === false && reviewsSummary.navIsDetailChild === true, `reviews: detail nav is a card sibling so the shared overlay pins it (${JSON.stringify({ navInsideCard: reviewsSummary.navInsideCard, navIsDetailChild: reviewsSummary.navIsDetailChild })})`],
    [reviewsRowClick.rowTitle !== "" && reviewsSelect.detailTitle.includes(reviewsRowClick.rowTitle) && reviewsSelect.comments >= 1, `reviews: selecting a thread row swaps the detail pane (${JSON.stringify(reviewsSelect)})`],
    [reviewsMobileScrollReset.beforeCardScrollTop > 0 && reviewsMobileScrollReset.beforeSelectedIndex !== reviewsMobileScrollReset.afterSelectedIndex && reviewsMobileScrollReset.afterCardScrollTop === 0 && reviewsMobileScrollReset.afterDetailScrollTop === 0 && reviewsMobileScrollReset.nextDisabled === false, `reviews: switching detail identities resets both mobile and desktop scroll containers (${JSON.stringify(reviewsMobileScrollReset)})`],
    // deep link: a board card's focus link opens the graph in the focus view
    [boardGraphLinks >= 1, `board: "focus in graph" links rendered (${boardGraphLinks} >= 1)`],
    // every linked card also shows its relation count in the meta row — the two
    // affordances come from the same relationCounts map, so they must agree.
    [boardRelationCounts === boardGraphLinks, `board: relation counts rendered on every linked card (${boardRelationCounts} === ${boardGraphLinks})`],
    [has(deepLinkHtml, "graph-list-back"), "deep link: board card opens the graph in the focus view"],
    [/react-flow__node/.test(deepLinkHtml), "deep link: focused graph canvas mounted"],
    // the focused item has >=1 edge (the "focus in graph" link only shows for
    // linked items), so the focus subgraph must DRAW that relationship as an edge
    // path — guards the "1 link counted but no line visible" class of bug.
    [/react-flow__edge-path/.test(deepLinkHtml), "deep link: focus view draws the relationship edge (path)"],
    [/rf-edge-label/.test(deepLinkHtml), "deep link: focus view labels the relationship edge"],
    [deepLinkGeometry.labelCount >= 1, `deep link: relationship labels measured (${deepLinkGeometry.labelCount || 0} >= 1)`],
    [deepLinkGeometry.labelsClearNodes === true, "deep link: relationship labels do not overlap node cards"],
    [deepLinkGeometry.nodeCount < 2 || deepLinkGeometry.minNodeGap >= 48, `deep link: focused node cards keep readable spacing (${deepLinkGeometry.minNodeGap}px >= 48px)`],
    [deepLinkSearch === "", `deep link: the global search bar stays empty ("${deepLinkSearch}")`],
    [JSON.stringify(deepLinkRange.types) === JSON.stringify(["text", "text"]) && JSON.stringify(deepLinkRange.placeholders) === JSON.stringify(["YYYY/MM/DD", "YYYY/MM/DD"]) && /^\d{4}\/\d{2}\/\d{2}$/.test(deepLinkRange.from || "") && /^\d{4}\/\d{2}\/\d{2}$/.test(deepLinkRange.to || ""), `deep link: range dates render as fixed YYYY/MM/DD text (${deepLinkRange.from || "empty"} to ${deepLinkRange.to || "empty"})`],
    [deepLinkRange.pickerButtons === 2, `deep link: range date picker buttons stay rendered while focus suspends controls (${deepLinkRange.pickerButtons || 0})`],
    [deepLinkRange.from !== "" && deepLinkRange.to !== "" && JSON.stringify(deepLinkRange.active) === JSON.stringify(["this week"]), `deep link: arrival keeps the default this week range (${deepLinkRange.from || "empty"} to ${deepLinkRange.to || "empty"})`],
    // canvas node title = a real provider link (anchor, new tab, drag-safe)
    [nodeTitleLink.found === true, "graph node: title element present on the focused canvas"],
    [nodeTitleLink.isAnchor === true && /^https?:\/\//.test(nodeTitleLink.href), `graph node: title is a real link to the provider page (${nodeTitleLink.href || "none"})`],
    [nodeTitleLink.newTab === true, "graph node: title link opens a new tab with noopener"],
    [nodeTitleLink.noDrag === true, "graph node: title link opts out of node drag (nodrag)"],
    // focus is two-way URL-backed (deep-link in, side-list/canvas/back out)
    [urlFocus.arrival.includes("focus="), `url focus: deep-link arrival carries ?focus= (${urlFocus.arrival})`],
    [!urlFocus.afterBack.includes("focus=") && urlFocus.afterBackFlatList === true, `url focus: "all items" clears ?focus= and returns the flat list (${urlFocus.afterBack})`],
    [urlFocus.afterNode.includes("focus=") && urlFocus.afterNodeFocusView === true, `url focus: clicking a canvas node focuses it and writes ?focus= (${urlFocus.afterNode})`],
    [!urlFocus.afterHistory.includes("focus=") && urlFocus.afterHistoryFlatList === true, `url focus: history.back() steps back to the unfocused list (${urlFocus.afterHistory})`],
    // manual sync control plane: Header affordance + running/done states
    [syncInitial.rendered === true, "sync: Header Sync action rendered when control is available"],
    [syncInitial.enabled === true, "sync: Sync action is enabled before a run"],
    [syncRunning.disabled === true && /Sync/i.test(syncRunning.label), `sync: clicking Sync disables the button into the running state (${syncRunning.label})`],
    [/Synced|reloaded/.test(syncDone.status), `sync: a completed run shows the reloaded status (${syncDone.status})`],
    [pauseShown && pauseRunning && pauseIdle && pauseCleared, "sync: pause appears on slot release, survives an incremental and clears after resume"],
    [syncDone.enabled === true, "sync: the Sync action re-enables after the run completes"],
    [has(settingsSyncHtml, "settings-sync"), "sync: Settings exposes the advanced manual-sync section"],
    [has(settingsSyncHtml, "sync-mode") && has(settingsSyncHtml, "sync-source") && has(settingsSyncHtml, "sync-dry-run") && has(settingsSyncHtml, "sync-run-button"), "sync: Settings advanced controls render mode, source, dry-run, and run button"],
    // Settings -> Sources editor (writer-owned producer config, mocked capability)
    [has(settingsTabsHtml, "settings-tab") && has(settingsTabsHtml, "Display") && has(settingsTabsHtml, "Sources"), "config: Settings renders the Display/Sources sub-tab bar when the capability answers"],
    [sourcesTabDisplayGone, "config: the Sources tab replaces the display preferences instead of stacking under them"],
    [has(settingsConfigHtml, "Sources (producer config)"), "config: Settings exposes the Sources editor on the sources tab"],
    [m(settingsConfigHtml, /class="config-source"/g) >= 1, "config: the editor lists the configured sources"],
    [has(settingsConfigHtml, "credentials set") && has(settingsConfigHtml, "credentials missing"), "config: credential status renders as set/missing badges, never values"],
    [has(settingsConfigHtml, "config-add-source") && has(settingsConfigHtml, "config-save-button"), "config: add-source form and explicit save render"],
    // page 5: the settings repo filter renders its checkboxes + count
	    [has(settingsHtml, "settings-page"), "settings: page rendered"],
    ...[["Activity", activityCopyFailure], ["Commits", commitsCopyFailure]].map(([page, result]) => [
      result.present && result.failures?.length === 2 && result.failures.every((failure) => !failure.copied) && result.rejections?.length === 0 && result.success,
      `${page}: legacy and async clipboard refusals stay handled without copied feedback; success still copies (${JSON.stringify(result)})`,
    ]),
    [settingsVersion.present && settingsVersion.version === expectedClientVersion && /^[a-f0-9]{7}$/i.test(settingsVersion.build) && settingsVersion.backendUnavailable, "settings: embedded client release version/build and separate unavailable backend render"],
    [settingsVersion.copied === `Client (${STANDALONE_SMOKE ? "Standalone" : "Web"}): ${expectedClientVersion}\nBuild: ${settingsVersion.build}\nBackend: Unavailable` && settingsVersion.success === "Copied", "settings: Copy version writes only surface, version and build"],
    [settingsVersion.failure?.startsWith("Copy failed."), "settings: clipboard rejection offers manual copy without claiming success"],

	    [settingsRepos >= 2, `settings: repo checkboxes rendered (${settingsRepos} >= 2)`],
	    [/repos shown/.test(settingsHtml), "settings: repo count shown"],
	    // settings: source hide toggle, the read-only source color swatch, and the
	    // per-repo color picker (the new display controls)
	    [has(settingsHtml, "settings-source-show"), "settings: per-source show/hide toggle rendered"],
	    [firstPaintSystemDark?.theme === "night-owl" && firstPaintSystemDark?.colorScheme === "dark" && firstPaintSystemDark?.themeColor === "#030b22", `settings: first-paint System follows dark system mode (${JSON.stringify(firstPaintSystemDark)})`],
	    [firstPaintStorageBlockedLight?.theme === "paper" && firstPaintStorageBlockedLight?.colorScheme === "light" && firstPaintStorageBlockedLight?.themeColor === "#f4f3ed", `settings: first-paint System still follows light mode when storage is blocked (${JSON.stringify(firstPaintStorageBlockedLight)})`],
	    [firstPaintStoredLight?.theme === "paper" && firstPaintStoredLight?.colorScheme === "light" && firstPaintStoredLight?.themeColor === "#f4f3ed", `settings: first-paint stored Light wins over dark system mode (${JSON.stringify(firstPaintStoredLight)})`],
	    [firstPaintStoredDark?.theme === "night-owl" && firstPaintStoredDark?.colorScheme === "dark" && firstPaintStoredDark?.themeColor === "#030b22", `settings: first-paint stored Dark wins over light system mode (${JSON.stringify(firstPaintStoredDark)})`],
	    [firstPaintLegacyPaper?.theme === "paper" && firstPaintLegacyPaper?.colorScheme === "light" && firstPaintLegacyPaper?.themeColor === "#f4f3ed", `settings: first-paint legacy Paper storage maps to Light (${JSON.stringify(firstPaintLegacyPaper)})`],
	    [firstPaintLegacyNightOwl?.theme === "night-owl" && firstPaintLegacyNightOwl?.colorScheme === "dark" && firstPaintLegacyNightOwl?.themeColor === "#030b22", `settings: first-paint legacy Night Owl storage maps to Dark (${JSON.stringify(firstPaintLegacyNightOwl)})`],
    [has(settingsHtml, "Color mode") && colorModeBefore.found === true && colorModeBefore.before === "night-owl" && colorModeBefore.colorScheme === "dark" && colorModeBefore.themeColor === "#030b22" && colorModeBefore.value === "system" && JSON.stringify(colorModeBefore.options) === JSON.stringify(["system", "dark", "light"]) && JSON.stringify(colorModeBefore.labels) === JSON.stringify(["System", "Dark", "Light"]), `settings: color mode selector defaults to System and resolves dark (${JSON.stringify(colorModeBefore)})`],
	    [themeAfter.root === "paper" && themeAfter.stored === "light" && themeAfter.bg === "#f4f3ed", `settings: Light mode applies and persists (${JSON.stringify(themeAfter)})`],
    [settingsDisplayModel.boardControl === "checkbox" && settingsDisplayModel.liveControl === "checkbox" && settingsDisplayModel.boardChecked === true && !/Live feed only/i.test(settingsDisplayModel.boardHelp), `settings: Board data and Live tab use matching binary controls (${JSON.stringify(settingsDisplayModel)})`],
    [commitsFollowLatestToggle.found === true && commitsFollowLatestToggle.before === false && commitsFollowLatestToggle.after === true && commitsFollowLatestToggle.stored === "true", `settings: Follow latest commit defaults off and persists on (${JSON.stringify(commitsFollowLatestToggle)})`],
    [commitDetailRhythm.measured === true && commitDetailRhythm.gapBeforeBody >= 8 && commitDetailRhythm.metaTighterThanBody === true, `commits: the detail body panel is separated from the meta list (${JSON.stringify(commitDetailRhythm)})`],
    [commitFilesRail.enabled === true && commitFilesRail.isRailBlock === true && commitFilesRail.isFirstBlock === true && commitFilesRail.title === "Changed files" && commitFilesRail.inDetail === false && commitFilesRail.detailStillRenders === true, `commits: changed files lead the digest rail when enabled (${JSON.stringify(commitFilesRail)})`],
    [commitsCompactSplits.every(r => r.targetSha && r.filtersCollapsed && r.opened && r.fits && r.independentScroll && r.sha.includes(r.targetSha) && r.filesMounted && r.noHorizontalOverflow && r.overlayClosed && r.closed), `commits: foldable list/detail split and filter collapse (${JSON.stringify(commitsCompactSplits)})`],
    [commitsPhoneScroll.present === true && commitsPhoneScroll.scrollable === true && commitsPhoneScroll.overlaps === 0, `commits: phone columns scroll with the page without overlapping (${JSON.stringify(commitsPhoneScroll)})`],
    [commitsMobileBeforeTap.selected === true && commitsMobileBeforeTap.overlayOpen === false && commitsMobileBeforeTap.targetSha !== "" && commitsMobileDetail.open === true && commitsMobileDetail.fixed === true && commitsMobileDetail.selectedIsTappedRow === true && commitsMobileDetail.selectedRows === 1 && commitsMobileDetail.detailSha.startsWith(commitsMobileBeforeTap.targetSha) && commitsMobileDetail.detailVisible === true && commitsMobileDetail.filesMounted === true && commitsMobileDetail.filesHiddenOnInfo === true && commitsMobileDetail.listHidden === true && commitsMobileDetail.overviewHidden === true && commitsMobileDetail.backLabel.includes("commits") && commitsMobileDetail.noHorizontalOverflow === true && commitsMobileWide.overlayClosed === true && commitsMobileWide.dialogRemoved === true && commitsMobileWide.detailVisible === true && commitsMobilePortraitReturn.closed === true && commitsMobilePortraitReturn.rowPresent === true && commitsMobileAfterBack.closed === true && commitsMobileAfterBack.listVisible === true && commitsMobileAfterBack.detailClosed === true && commitsMobileAfterBack.selectedRows === 0, `commits: phone detail opens for the tapped commit, handles rotation, then returns to the list (${JSON.stringify({ before: commitsMobileBeforeTap, open: commitsMobileDetail, wide: commitsMobileWide, portrait: commitsMobilePortraitReturn, back: commitsMobileAfterBack })})`],
    [commitFilesTree.rendered === true && commitFilesTree.rows === 11 && commitFilesTree.lines >= 17 && commitFilesTree.clipped === false && commitFilesTree.maxHeight === "none" && commitFilesTree.treeBeforeList === true && commitFilesTree.totalLast === true && commitFilesTree.summary === "11 directories, 11 files", `commits: the changed-files tree renders whole above the rows (${JSON.stringify(commitFilesTree)})`],
    [selectionSurfaces.length === 5 && selectionSurfaces.every(s => s.found && s.themes.length === 2 && s.themes.every(t => t.matches && t.wrapperClear)), `selection: content lists share quiet card surfaces in both themes, without virtual-row shading (${JSON.stringify(selectionSurfaces)})`],
    [[commitFilesCompactFollowing, commitFilesCompactReleased].every(r => r.following && r.sha && r.file === `README-${r.sha.slice(0, 8)}.md`), `commits: compact following keeps files matched to the latest SHA with desktop file stats off (${JSON.stringify({ initial: commitFilesCompactFollowing, released: commitFilesCompactReleased })})`],
    [commitFilesRailOff.hasBlock === false && commitFilesRailOff.firstTitle === "Top authors" && commitFilesMobileDefault.detailVisible === true && commitFilesMobileDefault.filesMounted === true && commitFilesMobileDefault.fileRows > 0 && commitFilesMobileDefault.onlyFilePane === true, `commits: file stats stay opt-in for the desktop rail but a phone tap opens the detail and changed-file panes (${JSON.stringify({ desktop: commitFilesRailOff, mobile: commitFilesMobileDefault })})`],
    [commitsFollowLatestApplied.hasDetail === true && commitsFollowLatestApplied.mode === "Following latest" && commitsFollowLatestApplied.toolbar === true && commitsFollowLatestApplied.toolbarSingleLine === true && commitsFollowLatestApplied.selectedIsFirst === true && commitsFollowLatestApplied.selectedRows === 1 && commitsFollowLatestApplied.stored === "true", `commits: follow-latest opens detail with back and mode on one toolbar line (${JSON.stringify(commitsFollowLatestApplied)})`],
    [commitsFollowLatestTransition.mode === "Following latest" && commitsFollowLatestTransition.selectedIsFirst === true && commitsFollowLatestTransition.selectedRows === 1 && commitsFollowLatestTransition.selectionChanged === true && commitsFollowLatestTransition.detailMatches === true, `commits: follow-latest advances after the mounted page's source filter changes (${JSON.stringify(commitsFollowLatestTransition)})`],
    [commitsFollowLatestPin.selectedIsFirst === false && commitsFollowLatestPin.selectedRows === 1 && commitsFollowLatestPin.mode === "Pinned · follow latest" && commitsFollowLatestPin.hasRelease === true, `commits: selecting a row pins detail and exposes the follow-latest action (${JSON.stringify(commitsFollowLatestPin)})`],
    [commitsFollowLatestRelease.clicked === true && commitsFollowLatestRelease.selectedIsFirst === true && commitsFollowLatestRelease.mode === "Following latest" && commitsFollowLatestRelease.stored === "true", `commits: releasing the pin returns detail to the latest row (${JSON.stringify(commitsFollowLatestRelease)})`],
    [commitsFollowLatestClosed.hasDetail === false && commitsFollowLatestClosed.selectedRows === 0 && commitsFollowLatestClosed.stored === "true", `commits: closing detail hides it without disabling the follow preference (${JSON.stringify(commitsFollowLatestClosed)})`],
    [commitsFollowLatestReopened.selectedIsFirst === true && commitsFollowLatestReopened.selectedRows === 1 && commitsFollowLatestReopened.mode === "Following latest", `commits: a changed visible list restores following after detail was closed (${JSON.stringify(commitsFollowLatestReopened)})`],
    [commitsFollowLatestEmpty.rows === 0 && commitsFollowLatestEmpty.hasDetail === false && commitsFollowLatestEmpty.stored === "true", `commits: an empty list retains the enabled follow intent (${JSON.stringify(commitsFollowLatestEmpty)})`],
    [commitsFollowLatestRepopulated.selectedIsFirst === true && commitsFollowLatestRepopulated.selectedRows === 1 && commitsFollowLatestRepopulated.mode === "Following latest", `commits: following resumes when an empty list is populated again (${JSON.stringify(commitsFollowLatestRepopulated)})`],
    [commitsFollowLatestRestored.checked === false && commitsFollowLatestRestored.stored === "false", `settings: Follow latest commit can be disabled again (${JSON.stringify(commitsFollowLatestRestored)})`],
    [(settingsDisplayModel.liveStatusRows || []).some((row) => /latest seq 3/.test(row)) && (settingsDisplayModel.liveStatusRows || []).some((row) => /Webhook setup hint: github https:\/\/deploy\.example\/webhooks\/github/.test(row)) && (settingsDisplayModel.liveStatusRows || []).some((row) => /Allowlist enabled for 2 projects/.test(row)), `settings: Live diagnostics render latest event, webhook hint, and allowlist (${JSON.stringify(settingsDisplayModel.liveStatusRows || [])})`],
    [settingsDisplayModel.liveRefreshLabel === "Refresh" && liveStatusRefresh.clicked === true && liveCapabilitiesAfterRefresh > liveCapabilitiesBeforeRefresh, `settings: Live diagnostics refresh re-probes capabilities (${liveCapabilitiesBeforeRefresh} -> ${liveCapabilitiesAfterRefresh}, ${JSON.stringify(liveStatusRefresh)})`],
    [connectionGroupAfterConnect === true, "settings: connecting a server preserves the open Connection section"],
    [JSON.stringify(settingsGroups?.initial?.map((group) => group.title)) === JSON.stringify(["Connection & sync", "Appearance", "Navigation", "Board & repositories", "Commits", "Live"]) && settingsGroups?.initial?.find((group) => group.title === "Appearance")?.open === true && settingsGroups?.initial?.find((group) => group.title === "Navigation")?.open === false && settingsGroups?.expanded === true, `settings: related controls have discoverable, expandable groups (${JSON.stringify(settingsGroups)})`],
    [settingIndex("Server") < settingIndex("Color mode") && settingIndex("Default tab") > settingIndex("Color mode") && settingIndex("Tab order") > settingIndex("Default tab") && settingIndex("Board data") > settingIndex("Tab order") && settingIndex("Default range") > settingIndex("Board data") && settingIndex("Follow latest commit") > settingIndex("Default range") && settingIndex("Live tab") > settingIndex("Follow latest commit"), `settings: connection, appearance, navigation, board, commits and Live controls stay grouped (${(settingsDisplayModel.headings || []).join(" > ")})`],
    [tabOrderClick.clicked === true && JSON.stringify(tabOrderBefore) === JSON.stringify(expectedTabOrderBeforeMove) && JSON.stringify(tabOrderAfterMove.labels) === JSON.stringify(expectedTabOrderAfterMove) && JSON.stringify(tabOrderAfterMove.rows) === JSON.stringify(expectedContentRowsAfterMove) && tabOrderAfterMove.stored === expectedStoredTabOrderAfterMove, `settings: tab order control moves Graph before Board while Live/Settings stay anchored (${JSON.stringify(tabOrderAfterMove)})`],
    [liveOnlySettings.boardChecked === false && liveOnlySettings.hasPreview === true && liveOnlySettings.hasTypes === true, `settings: Live-only mode still renders Live sub-settings (${JSON.stringify(liveOnlySettings)})`],
    [bothOffGuard.hasEnableLive === true && /Board data is turned off/.test(bothOffGuardHtml), `settings: both-off board route exposes an Enable Live affordance (${JSON.stringify(bothOffGuard)})`],
    [bothOffGuard.title === "Symphony Board" && bothOffGuard.hasBrandIcon === true && bothOffGuard.sourceChips === 0 && bothOffGuard.syncButton === false, `settings: both-off board route keeps brand-only header (${JSON.stringify(bothOffGuard)})`],
    [liveOnlySettings.liveChecked === true && boardDataOnlyReenabledTabs.liveChecked === true && boardDataOnlyReenabledTabs.boardData === "on" && JSON.stringify(boardDataOnlyReenabledTabs.visibleLabels) === JSON.stringify(expectedTabOrderAfterMove), `settings: turning only Board data off then on restores the saved tab order (${JSON.stringify(boardDataOnlyReenabledTabs)})`],
    [has(settingsHtml, "Default range") && has(settingsHtml, "settings-select"), "settings: default range selector rendered"],
    [has(settingsHtml, "color-swatch"), "settings: configured source color swatch rendered"],
    [has(settingsHtml, "color-input"), "settings: per-repo color override picker rendered"],
    [consoleErrors.length === 0, `no console errors (${consoleErrors.length})`],
    [exceptions.length === 0, `no uncaught exceptions (${exceptions.length})`],
    // A timed-out wait means a probe read an unrendered page, so every failure
    // downstream of it is suspect. Surfacing it as its own check is the
    // difference between "this page regressed" and "the machine was too slow";
    // guessing between those cost an afternoon before this was reported.
    [commitsMobileDetail.navVisible === true && commitsMobileDetail.hasFilesButton === true && commitsMobileDetail.filesMatchTappedSha === true, `commits: phone pane navigation and file identity match the tapped SHA (${JSON.stringify(commitsMobileDetail)})`],
    [commitFilesRequestsBeforePhoneTap === commitFilesRequestsAtDisable && commitFilesRequestsAfterPhoneTap > commitFilesRequestsBeforeFinalPhoneTap && commitFilesPhoneRequestedSha === commitFilesMobileDefault.detailSha && commitFilesMobileDefault.firstFile === `README-${commitFilesMobileDefault.detailSha.slice(0, 8)}.md`, `commits: phone tap alone requests the selected commit's changed files (${JSON.stringify({ before: commitFilesRequestsBeforePhoneTap, after: commitFilesRequestsAfterPhoneTap, sha: commitFilesPhoneRequestedSha, mobile: commitFilesMobileDefault })})`],
    [commitFilesMobileDefault.navVisible === true && commitFilesMobileDefault.navSpansPane === true && commitFilesMobileDefault.filesButtonRightAligned === true && commitFilesMobileDefault.infoPaneActive === true && commitFilesMobileDefault.filesPaneHidden === true && commitFilesMobileJump.headingVisible === true && commitFilesMobileJump.firstRowVisible === true && commitFilesMobileJump.filesPaneActive === true && commitFilesMobileJump.infoPaneHidden === true && commitFilesMobileJump.filesPaneSpansPane === true && commitFilesMobileJump.navClearOfContent === true && commitFilesMobileScroll.railScrollTop > 0 && commitFilesMobileScroll.splitScrollTop === 0 && commitFilesMobileScroll.navStable === true && commitFilesMobileScroll.footerStable === true && commitFilesMobileScroll.navClearOfContent === true && commitInfoMobileScroll.infoScrollTop > 0 && commitInfoMobileScroll.splitScrollTop === 0 && commitInfoMobileScroll.navStable === true && commitInfoMobileScroll.navClearOfContent === true && commitFilesMobileReturn.atTop === true && commitFilesMobileReturn.detailVisible === true && commitFilesMobileReturn.infoPaneActive === true && commitFilesMobileReturn.filesPaneHidden === true, `commits: phone switches separate Info and Files scrolling panes below a stable header (${JSON.stringify({ opened: commitFilesMobileDefault, files: commitFilesMobileJump, filesScroll: commitFilesMobileScroll, infoScroll: commitInfoMobileScroll, info: commitFilesMobileReturn })})`],
    [waitTimeouts.length === 0, `no waits timed out (${waitTimeouts.length})`],
  ];
  let ok = true;
  for (const [pass, label] of checks) {
    console.log(`  ${pass ? "✓" : "✗"} ${label}`);
    if (!pass) ok = false;
  }
  // Printed in the BOARD summary, which is the one that actually runs. An
  // earlier revision of this put it in the standalone branch by accident, so the
  // count appeared and the detail never did -- the same shape of mistake the
  // timeouts themselves cause: a diagnostic that reads as present but is inert.
  waitTimeouts.slice(0, 10).forEach((t) => console.error("    wait timed out:", t));
  if (waitTimeouts.length > 0) {
    console.error(
      `    ${waitTimeouts.length} wait(s) gave up after ${WAIT_MS}ms. A probe after a timeout reads an`,
    );
    console.error("    unrendered page, so treat its failure as unexplained until this line is gone.");
  }
  consoleErrors.slice(0, 5).forEach((e) => console.error("    console.error:", e.slice(0, 200)));
  exceptions.slice(0, 5).forEach((e) => console.error("    exception:", e.slice(0, 200)));
  if (!ok) fail("one or more render assertions failed");
  else console.log("render-smoke PASS: board rendered cleanly");
  }
} catch (err) {
  fail(err.message);
} finally {
  cleanup();
}
process.exit(process.exitCode || 0);
