import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

/**
 * Your code-review state for a session: per changed file, a verdict and a note.
 *
 * Stored server-side (one JSON per session under DATA_DIR/reviews) rather than in
 * the browser, so a review started on the desktop is still there on the phone, and
 * survives cleared site data. The file path is used purely as a JSON key — nothing
 * here touches the filesystem at that path.
 */
export type Verdict = 'approved' | 'needs-work' | 'question';
const VERDICTS = new Set<string>(['approved', 'needs-work', 'question']);
const NOTE_MAX = 4000;

export interface FileReview {
  verdict: Verdict | null;
  note: string;
  updatedAt: string;
}

export interface SessionReview {
  files: Record<string, FileReview>;
  updatedAt: string | null;
}

const DIR = path.join(DATA_DIR, 'reviews');

function fileFor(id: string): string {
  return path.join(DIR, `${id}.json`);
}

export function getReview(id: string): SessionReview {
  try {
    const r = JSON.parse(fs.readFileSync(fileFor(id), 'utf8'));
    if (r && typeof r === 'object' && r.files) return r as SessionReview;
  } catch {
    /* missing or corrupt — start fresh */
  }
  return { files: {}, updatedAt: null };
}

/**
 * Set one file's verdict/note. verdict:null + empty note removes the entry
 * entirely, so clearing a review leaves no residue.
 */
export function setFileReview(
  id: string,
  filePath: string,
  verdict: Verdict | null,
  note: string,
): SessionReview {
  if (verdict !== null && !VERDICTS.has(verdict)) throw new Error(`invalid verdict: ${verdict}`);
  const trimmed = String(note ?? '').slice(0, NOTE_MAX);
  const review = getReview(id);
  if (verdict === null && !trimmed) {
    delete review.files[filePath];
  } else {
    review.files[filePath] = { verdict, note: trimmed, updatedAt: new Date().toISOString() };
  }
  review.updatedAt = new Date().toISOString();
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(fileFor(id), JSON.stringify(review, null, 2));
  return review;
}
