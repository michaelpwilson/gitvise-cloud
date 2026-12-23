import { describe, expect, it } from 'vitest';
import { PREVIEW_DETAIL_MAX_CHARS, previewDetail } from '../src/previews/preview-detail';

/** What a pull request's page is told about an app that failed: the end of its output, safe to show. */

describe('previewDetail', () => {
  it('is the end of the output, by whole lines, with the exit code', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
    const detail = previewDetail(`${lines.join('\n')}\n`, 1)!;
    expect(detail.split('\n')).toEqual([...lines.slice(-39), 'exit code 1']);
  });

  it('is at most 4,000 characters, and never half a line', () => {
    const detail = previewDetail(Array.from({ length: 30 }, (_, i) => `${i}-`.padEnd(300, 'x')).join('\n'), 137)!;
    expect(detail.length).toBeLessThanOrEqual(PREVIEW_DETAIL_MAX_CHARS);
    for (const line of detail.split('\n').slice(0, -1)) expect(line).toHaveLength(300);
    expect(detail.endsWith('\nexit code 137')).toBe(true);
    expect(previewDetail('y'.repeat(50_000), 1)).toBe('exit code 1');
    expect(previewDetail(`${'z'.repeat(30_000)}\nthe last line`)).toBe('the last line');
  });

  it('has no escape sequences or control characters', () => {
    const output = '\u001b[31mError\u001b[0m: \u001b]8;;http://x\u0007link\u001b]8;;\u0007\r\ndone\u0000\u0008\t50%\r100%\u009b\u202e\u001bc';
    expect(previewDetail(output)).toBe('Error: link\ndone 50%\n100%');
  });

  it('keeps no environment value and no token', () => {
    const output = [
      'DATABASE_URL=postgres://app:hunter2@db/x npm_config__authToken=abc123 start',
      "  SESSION_SECRET: 'keep me out',",
      'sent gv_live_0123456789abcdef and gvs_bot_0123456789abcdef',
      'Authorization: Bearer abcdefghijklmnop',
      'jwt eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl here',
      'clone https://user:pa55word@example.com/r.git',
      'open https://previews.example/pr-preview/1234/secrettokenvalue/index.html?token=querysecret',
      'npm error code E404',
      'keys ghp_0123456789abcdefghij npm_0123456789abcdefghij sk-proj-0123456789abcdefghij AKIAABCDEFGHIJKLMNOP',
    ].join('\n');
    const detail = previewDetail(output)!;
    for (const secret of ['hunter2', 'abc123', 'keep me out', '0123456789abcdef', 'abcdefghijklmnop', 'c2lnbmF0dXJl', 'pa55word', 'secrettokenvalue', 'querysecret', 'AKIAABCDEFGHIJKLMNOP']) {
      expect(detail).not.toContain(secret);
    }
    expect(detail).toContain('DATABASE_URL=');
    expect(detail).toContain('npm error code E404');
  });

  it('is nothing when there is nothing to say', () => {
    expect(previewDetail('')).toBeUndefined();
    expect(previewDetail('\u001b[0m\n \n')).toBeUndefined();
  });

  it('reads hostile output quickly', () => {
    for (const unit of ['A', 'eyJ-', ' X', '//a:', '\u001b[', '\u001b]', 'gv_', 'Bearer ', '?token=', '_=']) {
      const began = performance.now();
      previewDetail(unit.repeat(200_000 / unit.length));
      expect(performance.now() - began, JSON.stringify(unit)).toBeLessThan(300);
    }
  });
});
