/**
 * The answers `@cloudflare/containers` gives in the container's place, when the container did not take or finish a
 * call. They are plain text with no code to go by, so their first words are kept here and nowhere else.
 * test/swarm-step-patience.test.ts holds them against the installed version of the library.
 */
export const CONTAINER_ANSWERS = [
  { status: 500, start: 'Container suddenly disconnected' },
  { status: 500, start: 'Error proxying request to container:' },
  { status: 500, start: 'Failed to start container:' },
  { status: 503, start: 'There is no Container instance available' },
  // The library passes the runtime's own words on here.
  { status: 429, start: 'you are requesting too many containers per second' },
] as const;

/** True when this answer is the library's and not apps/api's, whose errors are JSON problem documents. */
export function isContainerAnswer(status: number, body: string): boolean {
  const text = body.toLowerCase();
  return CONTAINER_ANSWERS.some((answer) =>
    answer.status === status && (status === 429 ? text.includes(answer.start.toLowerCase()) && !text.startsWith('{') : text.startsWith(answer.start.toLowerCase())),
  );
}
