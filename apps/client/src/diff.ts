// src/diff.ts -- a unified diff split into its files and lines for a diff
// view, and a changes summary as one line. Pure: no React, no DOM.

import { plural } from './view.ts';

export type PatchLineKind = 'hunk' | 'add' | 'del' | 'ctx' | 'note';

export interface PatchLine {
  readonly kind: PatchLineKind;
  readonly text: string;
  readonly oldNo: number | null;
  readonly newNo: number | null;
}

export interface PatchFile {
  path: string;
  isNew: boolean;
  isDeleted: boolean;
  added: number;
  removed: number;
  lines: PatchLine[];
}

/** A changes summary: how many files, lines added and removed, and commits not sent yet. */
export interface ChangesSummary {
  readonly files?: number;
  readonly added?: number;
  readonly removed?: number;
  readonly commits?: number;
}

/**
 * parsePatch(text) -> [{ path, isNew, isDeleted, added, removed, lines }]
 * lines: [{ kind: 'hunk' | 'add' | 'del' | 'ctx' | 'note', text, oldNo, newNo }]
 */
export function parsePatch(text: string | null | undefined): PatchFile[] {
  const files: PatchFile[] = [];
  let f: PatchFile | null = null;
  let oldNo = 0;
  let newNo = 0;
  // What is left of the hunk being read, per side: its body is consumed by its counts, so a removed
  // line that reads `-- x` (`--- x` in the patch) is a line, never a file header (the gateway's
  // src/reviews.ts `patchLines` reads it the same, and anchors comments by it).
  let remOld = 0;
  let remNew = 0;
  for (const raw of String(text || '').split('\n')) {
    if (f && (remOld > 0 || remNew > 0)) {
      if (raw.startsWith('+')) {
        remNew -= 1;
        f.added += 1;
        f.lines.push({ kind: 'add', text: raw.slice(1), oldNo: null, newNo: newNo++ });
        continue;
      }
      if (raw.startsWith('-')) {
        remOld -= 1;
        f.removed += 1;
        f.lines.push({ kind: 'del', text: raw.slice(1), oldNo: oldNo++, newNo: null });
        continue;
      }
      if (raw.startsWith(' ') || raw === '') {
        remOld -= 1;
        remNew -= 1;
        f.lines.push({ kind: 'ctx', text: raw.slice(1), oldNo: oldNo++, newNo: newNo++ });
        continue;
      }
      if (raw.startsWith('\\')) {
        f.lines.push({ kind: 'note', text: raw, oldNo: null, newNo: null });
        continue;
      }
      // Anything else ends a hunk that was shorter than it said.
      remOld = 0;
      remNew = 0;
    }
    const head = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
    if (head) {
      f = { path: head[2] ?? '', isNew: false, isDeleted: false, added: 0, removed: 0, lines: [] };
      files.push(f);
      continue;
    }
    if (!f) continue;
    if (raw.startsWith('new file')) f.isNew = true;
    else if (raw.startsWith('deleted file')) f.isDeleted = true;
    else if (raw.startsWith('index ') || raw.startsWith('--- ') || raw.startsWith('+++ ') || raw.startsWith('similarity') || raw.startsWith('old mode') || raw.startsWith('new mode')) continue;
    else if (raw.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(raw);
      oldNo = m ? Number(m[1]) : 0;
      newNo = m ? Number(m[3]) : 0;
      remOld = m ? (m[2] === undefined ? 1 : Number(m[2])) : 0;
      remNew = m ? (m[4] === undefined ? 1 : Number(m[4])) : 0;
      f.lines.push({ kind: 'hunk', text: raw, oldNo: null, newNo: null });
    } else if (raw.startsWith('+')) {
      f.added += 1;
      f.lines.push({ kind: 'add', text: raw.slice(1), oldNo: null, newNo: newNo++ });
    } else if (raw.startsWith('-')) {
      f.removed += 1;
      f.lines.push({ kind: 'del', text: raw.slice(1), oldNo: oldNo++, newNo: null });
    } else if (raw.startsWith(' ')) {
      f.lines.push({ kind: 'ctx', text: raw.slice(1), oldNo: oldNo++, newNo: newNo++ });
    } else if (raw.startsWith('\\') || raw.startsWith('Binary')) {
      f.lines.push({ kind: 'note', text: raw, oldNo: null, newNo: null });
    }
  }
  return files;
}

/** "3 files +20 −4 · 1 not sent yet" for a changes summary ({files, added, removed, commits}). */
export function changesLine(c: ChangesSummary | null | undefined): string {
  if (!c) return '';
  const parts: string[] = [];
  if (c.files) parts.push(`${plural(c.files, 'file')} +${c.added || 0} −${c.removed || 0}`);
  if (c.commits) parts.push(`${c.commits} not sent yet`);
  return parts.join(' · ');
}

/** The text of a NEW file from its parsed diff (every line was added), or null for anything else. */
export function addedText(file: PatchFile | null | undefined): string | null {
  if (!file || !file.isNew) return null;
  return file.lines.filter((l) => l.kind === 'add').map((l) => l.text).join('\n') + '\n';
}

/** A parsed file's diff as plain text, the way `git diff` prints it (for copying). */
export function diffText(file: PatchFile): string {
  return file.lines.map((l) => (l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : l.kind === 'ctx' ? ' ' : '') + l.text).join('\n') + '\n';
}
