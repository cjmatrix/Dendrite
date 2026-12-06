import { injectable } from "tsyringe";
import { embeddingService } from "./EmbeddingService";
import fs from "fs";
import crypto from "crypto";
import LlamaCloud from "@llamaindex/llama-cloud";
import { redisConnection } from "../config/redis";
import { computeFileHash } from "../utils/fileHasher";

/* -------------------------------------------------------------------------- */
/*  Constants                                                                  */
/* -------------------------------------------------------------------------- */

const LLAMA_TIER = "agentic";
const LLAMA_VERSION = "latest";
// Bump this whenever the cached payload shape or parser settings change.
const LLAMA_CACHE_VERSION = "v2";
const LLAMA_CACHE_PREFIX = `llamaparse:${LLAMA_CACHE_VERSION}:${LLAMA_TIER}:${LLAMA_VERSION}:`;
const LLAMA_CACHE_TTL = 60 * 60 * 24; // 24h
const LLAMA_LOCK_TTL = 300; // seconds
const LLAMA_LOCK_POLL_MS = 2000;
const LLAMA_LOCK_MAX_WAIT_MS = 5 * 60 * 1000;

const EMBED_BATCH_SIZE = 64;
const EMBED_RETRIES = 3;

const MAX_CODE_LINES = 500; // a fence that doesn't close within this is treated as text
const MAX_TABLE_LINES = 5000;
const HEADING_RESERVE_TOKENS = 64; // room left so a heading can travel with its content
const MIN_CANDIDATES_FOR_PERCENTILE = 10;

/* -------------------------------------------------------------------------- */
/*  Types                                                                      */
/* -------------------------------------------------------------------------- */

export type SegmentKind =
  | "heading"
  | "paragraph"
  | "sentence"
  | "table"
  | "list"
  | "code"
  | "blockquote";

export interface Segment {
  text: string;
  kind: SegmentKind;
  /** Nearest heading text (leaf of headingPath). */
  heading: string;
  /** Full breadcrumb, e.g. ["Report", "Results", "Revenue"]. */
  headingPath: string[];
  /** 1-based page number from the parser output. */
  page: number;
  /** Atomic = never cut through it (it may still be merged with neighbours). */
  atomic: boolean;
  /** True for the 2nd+ sentence of a paragraph (re-joined with a space). */
  continues?: boolean;
}

export interface SemanticChunk {
  id: string;
  content: string;
  /**
   * Offsets into the *normalized* text (all chunks joined by "\n\n").
   * They do NOT map to the raw PDF or raw markdown; use pageStart/pageEnd for citations.
   */
  startIndex: number;
  endIndex: number;
  tokenEstimate: number;
  embedding?: number[];
  metadata: {
    headings: string[];
    headingPath: string[];
    kinds: SegmentKind[];
    pageStart: number;
    pageEnd: number;
    chunkIndex: number;
    totalChunks?: number;
  };
}

export interface ChunkingOptions {
  /** Absolute cosine cut-off. If omitted, a per-document percentile is used instead. */
  similarityThreshold?: number;
  /** Lowest N% of adjacent-window similarities become breakpoints (default 20). */
  breakpointPercentile?: number;
  windowSize?: number;
  minChunkTokens?: number;
  maxChunkTokens?: number;
  /** Embed the final chunk text (with heading breadcrumb) and attach it. */
  embedChunks?: boolean;
  /** Remove repeated page headers/footers/page numbers (default true). */
  removeBoilerplate?: boolean;
  /** Strip leading "[12] " markers at line starts (default true, same as before). */
  stripBracketNumbers?: boolean;
  /** Join words split by a line-break hyphen: "exam-\nple" -> "example" (default true). */
  dehyphenate?: boolean;
}

type EmbedTask = Parameters<typeof embeddingService.embedBatch>[1];

interface HeadingFrame {
  level: number;
  text: string;
}

interface RawChunk {
  segments: Segment[];
  tokens: number;
}

/* -------------------------------------------------------------------------- */
/*  Regexes                                                                    */
/* -------------------------------------------------------------------------- */

const HEADING_RE = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/;
const HR_RE = /^([-*_])(?:\s*\1){2,}$/;
const IMAGE_LINE_RE = /^!\[([^\]]*)\]\([^)]*\)$/;
// Real list markers only: bullets or 1-3 digit numbers. NOT "Note:" / "Dr." / "A." etc.
const LIST_ITEM_RE = /^(?:[-*+•◦▪‣●○■□]|\d{1,3}[.)])\s+/;
// What may interrupt a paragraph (CommonMark: only bullets or "1." can).
const LIST_INTERRUPT_RE = /^(?:[-*+•◦▪‣●○■□]|1[.)])\s+/;
const TABLE_SEPARATOR_RE = /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/* -------------------------------------------------------------------------- */
/*  Small utilities                                                            */
/* -------------------------------------------------------------------------- */

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0,
    normA = 0,
    normB = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA === 0 || normB === 0
    ? 0
    : dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function averageVectors(vecs: number[][]): number[] {
  if (vecs.length === 0) return [];
  const dim = vecs[0].length;
  const sum = new Array(dim).fill(0);
  for (const v of vecs) for (let k = 0; k < dim; k++) sum[k] += v[k];
  return sum.map((x) => x / vecs.length);
}

/**
 * Script-aware token estimate. Latin text ~3.5 chars/token; CJK and Indic /
 * Arabic / Cyrillic etc. are far denser. Still an approximation: swap in a real
 * tokenizer if you need exact limits.
 */
function estimateTokens(text: string): number {
  let t = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x250) t += 1 / 3.5;
    else if (
      (c >= 0x3040 && c <= 0x30ff) ||
      (c >= 0x3400 && c <= 0x9fff) ||
      (c >= 0xac00 && c <= 0xd7af)
    )
      t += 0.8;
    else if (c >= 0xd800 && c <= 0xdfff) t += 0.5; // surrogate halves (emoji etc.)
    else t += 0.6; // Indic, Arabic, Cyrillic, Greek, ...
  }
  return Math.ceil(t);
}

function percentileValue(sortedAsc: number[], pct: number): number {
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.floor((sortedAsc.length * pct) / 100)),
  );
  return sortedAsc[idx];
}

function commonPrefixLen(a: string[], b: string[]): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

function isProse(s: Segment): boolean {
  return s.kind === "paragraph" || s.kind === "sentence";
}

function sumTokens(segs: Segment[]): number {
  let t = 0;
  for (const s of segs) t += estimateTokens(s.text);
  return t;
}

function mkChunk(segments: Segment[]): RawChunk {
  return { segments, tokens: sumTokens(segments) };
}

function joinSegments(segs: Segment[]): string {
  let out = "";
  segs.forEach((s, idx) => {
    if (idx === 0) out = s.text;
    else out += (s.continues ? " " : "\n\n") + s.text;
  });
  return out.trim();
}

async function withRetry<T>(fn: () => Promise<T>, attempts: number): Promise<T> {
  let lastErr: unknown;
  for (let a = 0; a < attempts; a++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (a < attempts - 1) {
        await new Promise((r) => setTimeout(r, 1000 * 2 ** a));
      }
    }
  }
  throw lastErr;
}

/** Batched + retried embedding with a hard length check (a mismatch would silently misalign everything). */
async function embedInBatches(texts: string[], task: EmbedTask): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBED_BATCH_SIZE);
    const vecs = await withRetry(
      () => embeddingService.embedBatch(batch, task),
      EMBED_RETRIES,
    );
    if (!Array.isArray(vecs) || vecs.length !== batch.length) {
      throw new Error(
        `embedBatch returned ${Array.isArray(vecs) ? vecs.length : "invalid"} vectors for ${batch.length} inputs`,
      );
    }
    out.push(...vecs);
  }
  return out;
}



// eslint-disable-next-line @typescript-eslint/no-explicit-any
const IntlAny = Intl as any;
const sentenceSegmenter =
  typeof IntlAny.Segmenter === "function"
    ? new IntlAny.Segmenter("en", { granularity: "sentence" })
    : null;

// A "sentence" ending in one of these is really an abbreviation / initial.
const ABBREV_END_RE =
  /(?:\b(?:Dr|Mr|Mrs|Ms|Prof|Sr|Jr|St|vs|Inc|Ltd|Co|Corp|Fig|Figs|Eq|Vol|al|cf)|\be\.g|\bi\.e|\b[A-Z])\.$/;

function splitSentences(text: string): string[] {
  let parts: string[];
  if (sentenceSegmenter) {
    parts = Array.from(
      sentenceSegmenter.segment(text) as Iterable<{ segment: string }>,
      (s) => s.segment.trim(),
    ).filter(Boolean);
  } else {
    parts = text
      .split(/(?<=[.!?。！？।])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const merged: string[] = [];
  for (const p of parts) {
    const prev = merged[merged.length - 1];
    if (prev !== undefined && ABBREV_END_RE.test(prev)) {
      merged[merged.length - 1] = `${prev} ${p}`;
    } else {
      merged.push(p);
    }
  }
  return merged;
}


/*  Structure-aware splitting of oversized segments                            */


/** Code-point-safe last resort (never cuts a surrogate pair). */
function hardSplit(text: string, limit: number): string[] {
  const out: string[] = [];
  let buf = "";
  let tok = 0;
  for (const ch of Array.from(text)) {
    const t = estimateTokens(ch);
    if (tok + t > limit && buf) {
      out.push(buf);
      buf = "";
      tok = 0;
    }
    buf += ch;
    tok += t;
  }
  if (buf) out.push(buf);
  return out;
}

/** Greedily packs units into pieces <= limit tokens (counting `overhead` per piece). */
function packUnits(
  units: string[],
  joiner: string,
  limit: number,
  overhead = 0,
  oversize?: (unit: string, lim: number) => string[],
): string[] {
  const out: string[] = [];
  let buf: string[] = [];
  let bufTok = overhead;
  const joinTok = estimateTokens(joiner);
  const flush = () => {
    if (buf.length) {
      out.push(buf.join(joiner));
      buf = [];
      bufTok = overhead;
    }
  };
  for (const u of units) {
    const t = estimateTokens(u);
    if (t + overhead > limit) {
      flush();
      const lim = Math.max(1, limit - overhead);
      out.push(...(oversize ? oversize(u, lim) : hardSplit(u, lim)));
      continue;
    }
    if (buf.length && bufTok + joinTok + t > limit) flush();
    bufTok += t + (buf.length ? joinTok : 0);
    buf.push(u);
  }
  flush();
  return out;
}

function splitProse(text: string, limit: number): string[] {
  return packUnits(splitSentences(text), " ", limit, 0, (u, lim) =>
    packUnits(u.split(/\s+/).filter(Boolean), " ", lim),
  );
}

function splitTable(text: string, limit: number): string[] {
  // HTML table: split by <tr>, repeat the first row as header.
  if (/^\s*<table\b/i.test(text)) {
    const rows = text.match(/<tr\b[\s\S]*?<\/tr\s*>/gi);
    if (!rows || rows.length < 2) return splitProse(text, limit);
    const open = "<table>\n";
    const close = "\n</table>";
    const header = rows[0];
    const useHeader = estimateTokens(open + header + close) < limit * 0.6;
    const body = useHeader ? rows.slice(1) : rows;
    const head = useHeader ? header + "\n" : "";
    const overhead = estimateTokens(open + head + close);
    return packUnits(body, "\n", limit, overhead).map(
      (p) => `${open}${head}${p}${close}`,
    );
  }

  // Markdown table: split by rows, repeat header + separator row in every part.
  const lines = text.split("\n");
  const hasHeader = lines.length >= 2 && TABLE_SEPARATOR_RE.test(lines[1].trim());
  let headerText = hasHeader ? lines.slice(0, 2).join("\n") : "";
  let body = hasHeader ? lines.slice(2) : lines;
  if (headerText && estimateTokens(headerText) >= limit * 0.6) {
    headerText = "";
    body = lines;
  }
  const overhead = headerText ? estimateTokens(headerText) + 1 : 0;
  return packUnits(body, "\n", limit, overhead).map((p) =>
    headerText ? `${headerText}\n${p}` : p,
  );
}

function splitCode(text: string, limit: number): string[] {
  const lines = text.split("\n");
  if (lines.length < 3) return splitProse(text, limit);
  const open = lines[0];
  const close = lines[lines.length - 1];
  const body = lines.slice(1, -1);
  const overhead = estimateTokens(`${open}\n${close}`) + 1;
  return packUnits(body, "\n", limit, overhead).map(
    (p) => `${open}\n${p}\n${close}`,
  );
}

function splitList(text: string, limit: number): string[] {
  const items: string[] = [];
  for (const l of text.split("\n")) {
    // Un-indented marker = new top-level item; everything else belongs to the previous item.
    if (items.length === 0 || LIST_ITEM_RE.test(l)) items.push(l);
    else items[items.length - 1] += "\n" + l;
  }
  return packUnits(items, "\n", limit);
}

function splitOversizeSegment(seg: Segment, limit: number): Segment[] {
  let parts: string[];
  switch (seg.kind) {
    case "table":
      parts = splitTable(seg.text, limit);
      break;
    case "code":
      parts = splitCode(seg.text, limit);
      break;
    case "list":
      parts = splitList(seg.text, limit);
      break;
    default:
      parts = splitProse(seg.text, limit);
  }
  parts = parts.filter((p) => p.trim().length > 0);
  if (parts.length === 0) return [seg];
  return parts.map((p) => ({ ...seg, text: p, continues: false }));
}


/*  Page cleanup                                                               */


function cleanPageMarkdown(md: string, stripBracketNumbers: boolean): string {
  let t = md
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/[\u200b\ufeff]/g, "");
  if (stripBracketNumbers) t = t.replace(/^\[\d+\]\s?/gm, "");
  return t;
}

const PAGE_NUMBER_RE = /^[-–—\s]*(?:page\s+)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?[-–—\s]*$/i;

function boilerplateKey(line: string): string {
  const t = line.trim();
  // never touch tables / html (they legitimately repeat header rows) or headings / list items
  if (
    !t ||
    t.length > 120 ||
    t.startsWith("|") ||
    t.startsWith("<") ||
    HEADING_RE.test(t) ||
    LIST_ITEM_RE.test(t)
  ) {
    return "";
  }
  // "7", "Page 7", "7 of 20", "- 7 -" all count as the same footer
  if (PAGE_NUMBER_RE.test(t)) return "<page-number>";
  // everything else must repeat *exactly* (digits are NOT normalized, so "Section 3" != "Section 4")
  return t.toLowerCase().replace(/\s+/g, " ");
}

/**
 * Removes lines that repeat at the top/bottom of most pages (running headers,
 * footers, page numbers). Only active for documents with >= 5 pages.
 */
function stripRepeatedHeadersFooters(pages: string[]): string[] {
  if (pages.length < 5) return pages;
  const EDGE = 3;

  const info = pages.map((p) => {
    const lines = p.split("\n");
    const nonEmpty: number[] = [];
    lines.forEach((l, k) => {
      if (l.trim()) nonEmpty.push(k);
    });
    const edges = [...new Set([...nonEmpty.slice(0, EDGE), ...nonEmpty.slice(-EDGE)])];
    return { lines, edges };
  });

  const counts = new Map<string, number>();
  for (const { lines, edges } of info) {
    const keys = new Set<string>();
    for (const k of edges) {
      const key = boilerplateKey(lines[k]);
      if (key) keys.add(key);
    }
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const threshold = Math.max(3, Math.ceil(pages.length * 0.6));
  return info.map(({ lines, edges }) => {
    const drop = new Set<number>();
    for (const k of edges) {
      const key = boilerplateKey(lines[k]);
      if (key && (counts.get(key) ?? 0) >= threshold) drop.add(k);
    }
    return drop.size
      ? lines.filter((_, k) => !drop.has(k)).join("\n")
      : lines.join("\n");
  });
}


/*  Markdown -> segments                                                       */


/** Lines that end a paragraph / a lazy list continuation. */
function isBlockStart(t: string): boolean {
  return (
    HEADING_RE.test(t) ||
    /^(```|~~~)/.test(t) ||
    t.startsWith("|") ||
    /^<table\b/i.test(t) ||
    t.startsWith(">") ||
    HR_RE.test(t) ||
    LIST_INTERRUPT_RE.test(t) ||
    IMAGE_LINE_RE.test(t)
  );
}

function readFencedCode(
  lines: string[],
  start: number,
): { text: string; next: number } | null {
  const first = lines[start].trim();
  const m = first.match(/^(`{3,}|~{3,})/);
  if (!m) return null;
  const fenceChar = m[1][0];
  const fenceLen = m[1].length;
  // "```inline```" on one line is not a fence
  if (fenceChar === "`" && first.slice(fenceLen).includes("`")) return null;

  const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
  const maxJ = Math.min(lines.length, start + 1 + MAX_CODE_LINES);
  for (let j = start + 1; j < maxJ; j++) {
    if (closeRe.test(lines[j].trim())) {
      return { text: lines.slice(start, j + 1).join("\n"), next: j + 1 };
    }
  }
  return null; // unclosed: don't swallow the rest of the document
}

function readTable(
  lines: string[],
  start: number,
): { text: string; next: number } | null {
  const first = lines[start].trim();

  if (/^<table\b/i.test(first)) {
    let depth = 0;
    let i = start;
    const block: string[] = [];
    while (i < lines.length && block.length < MAX_TABLE_LINES) {
      const l = lines[i].toLowerCase();
      depth += (l.match(/<table\b/g) ?? []).length;
      depth -= (l.match(/<\/table\s*>/g) ?? []).length;
      block.push(lines[i]);
      i++;
      if (depth <= 0) return { text: block.join("\n"), next: i };
    }
    return null; // never closed
  }

  if (first.startsWith("|") && first.indexOf("|", 1) !== -1) {
    const block: string[] = [];
    let i = start;
    while (i < lines.length && lines[i].trim().startsWith("|")) {
      block.push(lines[i]);
      i++;
    }
    return { text: block.join("\n"), next: i };
  }
  return null;
}

function readBlockquote(lines: string[], start: number): { text: string; next: number } {
  const block: string[] = [];
  let i = start;
  while (i < lines.length && lines[i].trim().startsWith(">")) {
    block.push(lines[i]);
    i++;
  }
  return { text: block.join("\n"), next: i };
}

function readList(lines: string[], start: number): { text: string; next: number } | null {
  const block: string[] = [];
  let i = start;
  let items = 0;
  while (i < lines.length) {
    const line = lines[i];
    const t = line.trim();
    if (t === "") {
      // loose list: a single blank line followed by another item keeps the list together
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === "") j++;
      const nextT = j < lines.length ? lines[j].trim() : "";
      if (
        j < lines.length &&
        j - i <= 2 &&
        LIST_ITEM_RE.test(nextT) &&
        /^\d/.test(nextT) === /^\d/.test(lines[start].trim()) // same kind: bullets vs numbered
      ) {
        i = j;
        continue;
      }
      break;
    }
    if (LIST_ITEM_RE.test(t)) {
      items++;
      block.push(line);
      i++;
      continue;
    }
    // indented continuation, or a lazily wrapped line of the previous item
    if (items > 0 && (/^\s{2,}\S/.test(line) || !isBlockStart(t))) {
      block.push(line);
      i++;
      continue;
    }
    break;
  }
  if (items === 0) return null;
  // A lone "3. Something" line is almost always a numbered heading/paragraph, not a list
  if (items < 2 && /^\d/.test(lines[start].trim())) return null;
  return { text: block.join("\n"), next: i };
}

function joinParagraphLines(ls: string[], dehyphenate: boolean): string {
  let out = ls[0];
  for (let k = 1; k < ls.length; k++) {
    const next = ls[k];
    if (dehyphenate && /[a-z]-$/.test(out) && /^[a-z]/.test(next)) {
      out = out.slice(0, -1) + next;
    } else {
      out += " " + next;
    }
  }
  return out.trim();
}

function parsePage(
  markdown: string,
  page: number,
  stack: HeadingFrame[],
  out: Segment[],
  dehyphenate: boolean,
): void {
  const lines = markdown.split("\n");
  let i = 0;

  const emit = (text: string, kind: SegmentKind, atomic: boolean, continues = false) => {
    const t = text.trim();
    if (!t) return;
    out.push({
      text: t,
      kind,
      atomic,
      page,
      continues,
      heading: stack.length ? stack[stack.length - 1].text : "",
      headingPath: stack.map((h) => h.text),
    });
  };

  const emitHeading = (level: number, text: string) => {
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    stack.push({ level, text });
    emit(`${"#".repeat(level)} ${text}`, "heading", false);
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed === "" || HR_RE.test(trimmed)) {
      i++;
      continue;
    }

    // image-only line: keep alt text if there is any, drop the rest
    const img = trimmed.match(IMAGE_LINE_RE);
    if (img) {
      const alt = img[1].trim();
      if (alt) emit(`[Image: ${alt}]`, "paragraph", false);
      i++;
      continue;
    }

    // ATX heading
    const hm = trimmed.match(HEADING_RE);
    if (hm) {
      emitHeading(hm[1].length, hm[2].trim());
      i++;
      continue;
    }

    // fenced code
    if (/^(```|~~~)/.test(trimmed)) {
      const code = readFencedCode(lines, i);
      if (code) {
        emit(code.text, "code", true);
        i = code.next;
        continue;
      }
    }

    // tables
    if (trimmed.startsWith("|") || /^<table\b/i.test(trimmed)) {
      const table = readTable(lines, i);
      if (table) {
        emit(table.text, "table", true);
        i = table.next;
        continue;
      }
    }

    // blockquote
    if (trimmed.startsWith(">")) {
      const bq = readBlockquote(lines, i);
      emit(bq.text, "blockquote", true);
      i = bq.next;
      continue;
    }

    // list
    if (LIST_ITEM_RE.test(trimmed)) {
      const list = readList(lines, i);
      if (list) {
        emit(list.text, "list", true);
        i = list.next;
        continue;
      }
    }

    // setext heading ("Title\n=====" / "Title\n-----")
    const underline = lines[i + 1]?.trim();
    if (underline && /^(?:={2,}|-{2,})$/.test(underline)) {
      emitHeading(underline[0] === "=" ? 1 : 2, trimmed);
      i += 2;
      continue;
    }

    // paragraph: the first line is always consumed, so progress is guaranteed
    // and no line can ever be silently dropped
    const para: string[] = [trimmed];
    i++;
    while (i < lines.length) {
      const t = lines[i].trim();
      if (t === "" || isBlockStart(t)) break;
      para.push(t);
      i++;
    }

    const paraText = joinParagraphLines(para, dehyphenate);
    if (!paraText) continue;

    const sentences = splitSentences(paraText);
    if (sentences.length <= 2) {
      emit(paraText, "paragraph", false);
    } else {
      sentences.forEach((s, idx) => emit(s, "sentence", false, idx > 0));
    }
  }
}

function buildSegments(pages: string[], dehyphenate: boolean): Segment[] {
  const segments: Segment[] = [];
  const stack: HeadingFrame[] = [];
  pages.forEach((md, idx) => parsePage(md, idx + 1, stack, segments, dehyphenate));
  return segments;
}


/*  Boundary detection                                                         */


/**
 * Boundaries:
 *  - always before a heading (unless the previous segment is also a heading)
 *  - semantic: only before a prose segment, comparing the prose windows on each
 *    side (atomic blocks are skipped, windows never cross a heading)
 *  - never right after a heading, so headings stay with their content
 */
function findBoundaries(
  segments: Segment[],
  embeddings: Map<number, number[]>,
  windowSize: number,
  similarityThreshold: number | undefined,
  breakpointPercentile: number,
): Set<number> {
  const boundaries = new Set<number>();
  const candidates: { pos: number; sim: number }[] = [];

  for (let i = 0; i < segments.length - 1; i++) {
    const curr = segments[i];
    const next = segments[i + 1];

    if (next.kind === "heading") {
      if (curr.kind !== "heading") boundaries.add(i + 1);
      continue;
    }
    if (!isProse(next)) continue;

    const left: number[][] = [];
    for (let j = i; j >= 0 && left.length < windowSize; j--) {
      if (segments[j].kind === "heading") break;
      const e = embeddings.get(j);
      if (e) left.push(e);
    }
    const right: number[][] = [];
    for (let j = i + 1; j < segments.length && right.length < windowSize; j++) {
      if (segments[j].kind === "heading") break;
      const e = embeddings.get(j);
      if (e) right.push(e);
    }
    if (left.length === 0 || right.length === 0) continue;

    candidates.push({
      pos: i + 1,
      sim: cosineSimilarity(averageVectors(left), averageVectors(right)),
    });
  }

  let cutoff: number;
  if (similarityThreshold !== undefined) {
    cutoff = similarityThreshold;
  } else if (candidates.length >= MIN_CANDIDATES_FOR_PERCENTILE) {
    const sorted = candidates.map((c) => c.sim).sort((a, b) => a - b);
    cutoff = percentileValue(sorted, breakpointPercentile);
  } else {
    cutoff = -Infinity;
  }

  for (const c of candidates) if (c.sim < cutoff) boundaries.add(c.pos);
  return boundaries;
}

/* -------------------------------------------------------------------------- */
/*  Size enforcement                                                           */
/* -------------------------------------------------------------------------- */

function enforceTokenLimits(
  rawChunks: RawChunk[],
  minTokens: number,
  maxTokens: number,
): RawChunk[] {
  // 1) Split pass: break up over-long chunks, never leaving a heading stranded at the end.
  const split: RawChunk[] = [];
  for (const chunk of rawChunks) {
    if (chunk.tokens <= maxTokens) {
      split.push(chunk);
      continue;
    }
    let buf: Segment[] = [];
    let bufToks = 0;
    const flush = () => {
      if (buf.length === 0) return;
      const carry: Segment[] = [];
      while (buf.length > 1 && buf[buf.length - 1].kind === "heading") {
        carry.unshift(buf.pop() as Segment);
      }
      split.push(mkChunk(buf));
      buf = carry;
      bufToks = sumTokens(carry);
    };
    for (const seg of chunk.segments) {
      const tok = estimateTokens(seg.text);
      if (bufToks + tok > maxTokens && buf.length > 0) flush();
      buf.push(seg);
      bufToks += tok;
    }
    if (buf.length > 0) split.push(mkChunk(buf));
  }

  // 2) Merge pass: atomic chunks may merge too. A small chunk joins whichever
  //    neighbour shares more of its heading path (ties -> the smaller neighbour),
  //    as long as the result stays <= maxTokens.
  const result = split.slice();
  for (let i = 0; i < result.length; i++) {
    if (result.length === 1) break;
    const cur = result[i];
    if (cur.tokens >= minTokens) continue;

    const prev = i > 0 ? result[i - 1] : undefined;
    const next = i < result.length - 1 ? result[i + 1] : undefined;
    const prevOk = !!prev && prev.tokens + cur.tokens <= maxTokens;
    const nextOk = !!next && next.tokens + cur.tokens <= maxTokens;
    if (!prevOk && !nextOk) continue;

    let intoPrev: boolean;
    if (prevOk && nextOk) {
      const prevScore = commonPrefixLen(
        (prev as RawChunk).segments[(prev as RawChunk).segments.length - 1].headingPath,
        cur.segments[0].headingPath,
      );
      const nextScore = commonPrefixLen(
        cur.segments[cur.segments.length - 1].headingPath,
        (next as RawChunk).segments[0].headingPath,
      );
      if (prevScore !== nextScore) intoPrev = prevScore > nextScore;
      else intoPrev = (prev as RawChunk).tokens <= (next as RawChunk).tokens;
    } else {
      intoPrev = prevOk;
    }

    if (intoPrev && prev) {
      prev.segments.push(...cur.segments);
      prev.tokens += cur.tokens;
    } else if (next) {
      next.segments.unshift(...cur.segments);
      next.tokens += cur.tokens;
    }
    result.splice(i, 1);
    i--; // re-examine whatever now sits at index i
  }

  // 3) A heading with nothing after it at the very end of the document is noise.
  const last = result[result.length - 1];
  while (last && last.segments.length > 1 && last.segments[last.segments.length - 1].kind === "heading") {
    last.segments.pop();
  }
  if (last) last.tokens = sumTokens(last.segments);

  return result.filter((c) => c.segments.length > 0);
}

/* -------------------------------------------------------------------------- */
/*  Main chunker                                                               */
/* -------------------------------------------------------------------------- */

async function semanticChunk(
  pages: string[],
  options: ChunkingOptions = {},
): Promise<SemanticChunk[]> {
  const {
    similarityThreshold,
    breakpointPercentile = 20,
    windowSize = 3,
    minChunkTokens = 256,
    maxChunkTokens = 1024,
    embedChunks = false,
    removeBoilerplate = true,
    stripBracketNumbers = true,
    dehyphenate = true,
  } = options;

  const maxTokens = Math.max(64, maxChunkTokens);
  const minTokens = Math.min(minChunkTokens, Math.floor(maxTokens / 2));

  console.log("Initializing SEMANTIC CHUNKING");

  let cleaned = pages.map((p) => cleanPageMarkdown(p, stripBracketNumbers));
  if (removeBoilerplate) cleaned = stripRepeatedHeadersFooters(cleaned);

  const initialSegments = buildSegments(cleaned, dehyphenate);
  console.log(`COMPLETED BUILDING SEGMENTS (${initialSegments.length})`);

  // Split any single segment that is too big, structure-aware (rows / lines / sentences).
  const segLimit = Math.max(32, maxTokens - HEADING_RESERVE_TOKENS);
  const segments: Segment[] = [];
  for (const s of initialSegments) {
    if (estimateTokens(s.text) > segLimit) segments.push(...splitOversizeSegment(s, segLimit));
    else segments.push(s);
  }
  if (segments.length === 0) return [];

  // Embed only prose segments: they are the only ones used for boundary detection.
  const proseIdx: number[] = [];
  segments.forEach((s, idx) => {
    if (isProse(s)) proseIdx.push(idx);
  });
  const embeddings = new Map<number, number[]>();
  if (proseIdx.length > 0) {
    const vecs = await embedInBatches(
      proseIdx.map((idx) => segments[idx].text),
      "RETRIEVAL_DOCUMENT",
    );
    proseIdx.forEach((segIdx, k) => embeddings.set(segIdx, vecs[k]));
  }

  const boundaries = findBoundaries(
    segments,
    embeddings,
    windowSize,
    similarityThreshold,
    breakpointPercentile,
  );

  const rawChunks: RawChunk[] = [];
  let start = 0;
  for (const splitAt of [...boundaries].sort((a, b) => a - b)) {
    if (splitAt > start) rawChunks.push(mkChunk(segments.slice(start, splitAt)));
    start = splitAt;
  }
  rawChunks.push(mkChunk(segments.slice(start)));

  const adjusted = enforceTokenLimits(rawChunks, minTokens, maxTokens);

  // Assemble final chunks.
  let charOffset = 0;
  const finalChunks: SemanticChunk[] = adjusted.map((raw, i) => {
    const content = joinSegments(raw.segments);
    const pagesInChunk = raw.segments.map((s) => s.page);
    const chunk: SemanticChunk = {
      id: `chunk-${i}`,
      content,
      startIndex: charOffset,
      endIndex: charOffset + content.length,
      tokenEstimate: estimateTokens(content),
      metadata: {
        headings: [...new Set(raw.segments.map((s) => s.heading).filter(Boolean))],
        headingPath: raw.segments[0].headingPath,
        kinds: [...new Set(raw.segments.map((s) => s.kind))],
        pageStart: Math.min(...pagesInChunk),
        pageEnd: Math.max(...pagesInChunk),
        chunkIndex: i,
      },
    };
    charOffset += content.length + 2;
    return chunk;
  });
  finalChunks.forEach((c) => (c.metadata.totalChunks = finalChunks.length));

  // Embed the real chunk text (prefixed with its heading breadcrumb) rather than
  // averaging sentence vectors; there are far fewer chunks than segments.
  if (embedChunks && finalChunks.length > 0) {
    const texts = finalChunks.map((c) => {
      const crumb = c.metadata.headingPath.join(" > ");
      return crumb ? `${crumb}\n\n${c.content}` : c.content;
    });
    const vecs = await embedInBatches(texts, "RETRIEVAL_DOCUMENT");
    finalChunks.forEach((c, i) => (c.embedding = vecs[i]));
  }

  return finalChunks;
}

/* -------------------------------------------------------------------------- */
/*  Service                                                                    */
/* -------------------------------------------------------------------------- */

@injectable()
export class SemanticChunkingService {
  private client;

  constructor() {
    const apiKey = process.env.LLAMA_CLOUD_API_KEY;
    if (!apiKey) {
      throw new Error("LLAMA_CLOUD_API_KEY is not set");
    }
    this.client = new LlamaCloud({ apiKey });
  }

  async processDocument(
    pdfPath: string,
    options: ChunkingOptions = {},
  ): Promise<{ chunks: SemanticChunk[]; contentHash: string }> {
    const contentHash = computeFileHash(pdfPath);
    const pages = await this.extractPages(pdfPath, contentHash);
    const chunks = await semanticChunk(pages, options);
    return { chunks, contentHash };
  }

  /* ----------------------------- cache helpers ---------------------------- */

  private async readCache(cacheKey: string): Promise<string[] | null> {
    try {
      const raw = await redisConnection.get(cacheKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every((p) => typeof p === "string")) {
        console.log(`⚡ LlamaParse cache HIT (${parsed.length} pages)`);
        return parsed as string[];
      }
    } catch (err) {
      console.warn("Redis cache read failed, proceeding with LlamaParse:", err);
    }
    return null;
  }

  private async writeCache(cacheKey: string, pages: string[]): Promise<void> {
    try {
      await redisConnection.set(cacheKey, JSON.stringify(pages), "EX", LLAMA_CACHE_TTL);
      console.log(`Cached LlamaParse result (${pages.length} pages, TTL: 24h)`);
    } catch (err) {
      console.warn("Redis cache write failed:", err);
    }
  }

  /** Returns a lock token, or null if someone else holds it. Redis failure => proceed without a lock. */
  private async acquireLock(lockKey: string): Promise<string | null> {
    const token = crypto.randomUUID();
    try {
      const res = await redisConnection.set(lockKey, token, "EX", LLAMA_LOCK_TTL, "NX");
      return res === "OK" ? token : null;
    } catch (err) {
      console.warn("Redis lock failed, proceeding without lock:", err);
      return token;
    }
  }

  private async releaseLock(lockKey: string, token: string): Promise<void> {
    try {
      if ((await redisConnection.get(lockKey)) === token) {
        await redisConnection.del(lockKey);
      }
    } catch {
      /* lock expires on its own */
    }
  }

  private async waitForCache(cacheKey: string): Promise<string[] | null> {
    const deadline = Date.now() + LLAMA_LOCK_MAX_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, LLAMA_LOCK_POLL_MS));
      const cached = await this.readCache(cacheKey);
      if (cached) return cached;
    }
    return null;
  }

  /* ------------------------------ extraction ------------------------------ */

  /** Returns one markdown string per PDF page (page numbers = index + 1). */
  private async extractPages(pdfPath: string, contentHash: string): Promise<string[]> {
    if (!fs.existsSync(pdfPath)) {
      throw new Error(`File not found: ${pdfPath}`);
    }

    const cacheKey = `${LLAMA_CACHE_PREFIX}${contentHash}`;
    const cached = await this.readCache(cacheKey);
    if (cached) return cached;

    // Single-flight: if another request is already parsing this file, wait for its result.
    const lockKey = `${cacheKey}:lock`;
    const lockToken = await this.acquireLock(lockKey);
    if (!lockToken) {
      const waited = await this.waitForCache(cacheKey);
      if (waited) return waited;
      // timed out waiting: fall through and parse ourselves
    }

    try {
      const pages = await this.parseWithLlama(pdfPath);
      await this.writeCache(cacheKey, pages);
      return pages;
    } finally {
      if (lockToken) await this.releaseLock(lockKey, lockToken);
    }
  }

  private async parseWithLlama(pdfPath: string): Promise<string[]> {
    try {
      console.log(`Parsing PDF with LlamaParse (cache MISS): ${pdfPath}`);

      const file = await this.client.files.create({
        file: fs.createReadStream(pdfPath),
        purpose: "parse",
      });

      let result;
      try {
        result = await this.client.parsing.parse({
          file_id: file.id,
          tier: LLAMA_TIER,
          version: LLAMA_VERSION,
          expand: ["markdown"],
        });
      } finally {
        // Best-effort cleanup of the uploaded copy; ignored if the SDK has no such method.
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await (this.client.files as any).delete?.(file.id);
        } catch {
          /* ignore */
        }
      }

      if (!result?.markdown?.pages?.length) {
        throw new Error("No markdown pages returned from LlamaParse");
      }

      // Keep empty pages so page numbers stay aligned with the PDF.
      const pages: string[] = result.markdown.pages.map(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (page: any) => (page.markdown ?? "") as string,
      );

      if (!pages.some((p) => p.trim().length > 0)) {
        throw new Error("No markdown content extracted from LlamaParse");
      }

      const totalChars = pages.reduce((n, p) => n + p.length, 0);
      console.log(
        `LlamaParse extraction complete (${pages.length} pages, ${(totalChars / 1024).toFixed(1)} KB)`,
      );
      return pages;
    } catch (error: unknown) {
      throw new Error(
        `LlamaParse extraction failed: ${(error as Error).message || "Unknown error"}`,
      );
    }
  }
}